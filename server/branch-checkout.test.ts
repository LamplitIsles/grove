import { afterEach, expect, test } from "bun:test";
import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Workspace } from "./workspace";
import {
  ProjectEnvironments,
  type ProjectReadCommand,
} from "./project-environments";
import { FakeRuntime, memberPresetsFixtureSync } from "./testing";
import { projectCatalogue } from "./projects";

const exec = promisify(execFile);
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
const start = {
  project: "test",
  title: "Branch",
  spec: "#169",
  message: "Work",
};
const review = {
  ...start,
  profile: "standards",
  fixedPoint: "base",
  reviewedHead: "head",
};

async function fixture(command: ProjectReadCommand, worktree = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "grove-checkout-")));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  await mkdir(repo);
  const environments = new ProjectEnvironments(
    join(root, "config"),
    root,
    command,
  );
  const runtime = new FakeRuntime();
  const project = { alias: "test", name: "Test", path: repo, worktree };
  const projects = [project];
  const app = new Workspace({
    directory: join(root, "state"),
    runtime,
    environments,
    projects: async () => projects,
    reviewerSnapshot: async () => ({ prompt: "Review" }),
    memberPresets: memberPresetsFixtureSync(join(root, "state")),
  });
  cleanup.push(() => app.dispose());
  const orc = await app.createOrc("test", {
    fast: false,
    orc: { model: "sol", effort: "medium" },
  });
  return {
    root,
    repo,
    app,
    runtime,
    project,
    projects,
    token: runtime.agents.get(orc.id)!.token,
  };
}

test("ordinary checkout admission protects active members and rejects invalid output without launch", async () => {
  let calls = 0,
    current = "",
    output: unknown;
  const operations: string[] = [];
  const f = await fixture(async (_program, args) => {
    calls++;
    operations.push(args[1]);
    if (output instanceof Error) throw output;
    if (
      output === undefined &&
      args[1] === "checkout-resolve" &&
      args[3] !== current
    )
      throw new Error("not ready");
    if (args[1] === "checkout-open") current = args[3];
    return {
      stdout: JSON.stringify(
        output ?? { project: args[2], branch: args[3], path: f.repo },
      ),
      stderr: "",
    };
  });
  const worker = (await f.app.tool(f.token, "worker_start", {
    ...start,
    branch: "feature",
  })) as { id: string };
  expect(f.runtime.agents.get(worker.id)!.project.path).toBe(f.repo);
  expect(calls).toBe(1);
  const shared = (await f.app.tool(f.token, "worker_start", {
    ...start,
    branch: "feature",
  })) as { id: string };
  expect(f.runtime.agents.get(shared.id)!.project.path).toBe(f.repo);
  await expect(
    f.app.tool(f.token, "worker_start", { ...start, branch: "other" }),
  ).rejects.toThrow("another active");
  expect(operations).toEqual([
    "checkout-open",
    "checkout-resolve",
    "checkout-resolve",
  ]);
  const reviewer = (await f.app.tool(f.token, "reviewer_start", {
    ...review,
    branch: "feature",
  })) as { id: string };
  expect(f.runtime.agents.get(reviewer.id)!.project.path).toBe(f.repo);
  expect(calls).toBe(4);
  // A separate tree must also respect the active ordinary checkout.
  const other = await f.app.createOrc("test", {
    fast: false,
    orc: { model: "sol", effort: "medium" },
  });
  await expect(
    f.app.tool(f.runtime.agents.get(other.id)!.token, "worker_start", {
      ...start,
      branch: "other",
    }),
  ).rejects.toThrow("another active");
  for (const value of [
    new Error("unknown"),
    { project: "wrong", branch: "feature", path: f.repo },
    { project: "test", branch: "wrong", path: f.repo },
    { project: "test", branch: "feature", path: "relative" },
    { project: "test", branch: "feature", path: f.repo, extra: true },
  ]) {
    output = value;
    const before = f.runtime.agents.size;
    await expect(
      f.app.tool(f.token, "reviewer_start", { ...review, branch: "feature" }),
    ).rejects.toThrow("Cannot resolve");
    expect(f.runtime.agents.size).toBe(before);
  }
});

test("failed or uncertain Worker checkout never launches or falls back; preflight precedes OG", async () => {
  let calls = 0;
  const f = await fixture(async () => {
    calls++;
    throw new Error("unknown outcome");
  }, true);
  const before = f.runtime.agents.size;
  await expect(
    f.app.tool(f.token, "worker_start", { ...start, branch: "feature" }),
  ).rejects.toThrow("outcome is unknown; inspect");
  expect(calls).toBe(1);
  expect(f.runtime.agents.size).toBe(before);
  const reviewerError = await f.app
    .tool(f.token, "reviewer_start", { ...review, branch: "feature" })
    .catch((cause: Error) => cause.message);
  expect(reviewerError).toContain("Cannot resolve");
  expect(reviewerError).not.toContain("inspect");
  expect(calls).toBe(2);
  expect(f.runtime.agents.size).toBe(before);
  f.runtime.models = async () => [];
  await expect(
    f.app.tool(f.token, "worker_start", { ...start, branch: "feature" }),
  ).rejects.toThrow("unavailable worker model");
  expect(calls).toBe(2);
  expect(f.runtime.agents.size).toBe(before);
});

test("local known refusals and uncertain preparation have distinct safe errors", async () => {
  let outcome: unknown;
  const f = await fixture(async () => {
    if (outcome instanceof Error) throw outcome;
    return { stdout: String(outcome), stderr: "" };
  }, true);
  const before = f.runtime.agents.size;
  for (const [value, expected, unknown] of [
    [
      Object.assign(new Error("private"), {
        code: 1,
        stderr: "Error: invalid branch PRIVATE",
      }),
      "Invalid checkout branch",
      false,
    ],
    [
      Object.assign(new Error("private"), {
        code: 1,
        stderr: "Error: registered checkout has uncommitted changes PRIVATE",
      }),
      "uncommitted changes",
      false,
    ],
    [
      Object.assign(new Error("private"), {
        code: 1,
        stderr: "Error: initializer failed at x: PRIVATE",
      }),
      "initialization failed",
      false,
    ],
    [
      Object.assign(new Error("private"), {
        code: null,
        killed: true,
        signal: "SIGKILL",
      }),
      "outcome is unknown; inspect",
      true,
    ],
    ["not-json", "outcome is unknown; inspect", true],
    [
      JSON.stringify({ project: "test", branch: "feature", path: "/missing" }),
      "outcome is unknown; inspect",
      true,
    ],
  ] as const) {
    outcome = value;
    const error = await f.app
      .tool(f.token, "worker_start", { ...start, branch: "feature" })
      .catch((cause: Error) => cause.message);
    expect(error).toContain(expected);
    expect(error).not.toContain("PRIVATE");
    if (!unknown) expect(error).not.toContain("inspect");
    expect(f.runtime.agents.size).toBe(before);
  }
  const invalid = await f.app
    .tool(f.token, "worker_start", { ...start, branch: "-bad" })
    .catch((cause: Error) => cause.message);
  expect(invalid).toContain("Invalid checkout branch");
  expect(invalid).not.toContain("inspect");
  expect(f.runtime.agents.size).toBe(before);
});

test("simultaneous ordinary starts serialize mutation and protect the first member", async () => {
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let calls = 0;
  const f = await fixture(async (_program, args) => {
    calls++;
    if (args[1] === "checkout-resolve") throw new Error("not ready");
    entered();
    await gate;
    return {
      stdout: JSON.stringify({
        project: args[2],
        branch: args[3],
        path: f.repo,
      }),
      stderr: "",
    };
  });
  const first = f.app.tool(f.token, "worker_start", {
    ...start,
    branch: "one",
  });
  await started;
  const second = f.app.tool(f.token, "worker_start", {
    ...start,
    branch: "two",
  });
  const creating = f.app.createOrc("test", {
    fast: false,
    orc: { model: "sol", effort: "medium" },
  });
  f.runtime.historySessions.set("saved-thread", {
    threadId: "saved-thread",
    title: "Saved",
    preview: "",
    cwd: f.repo,
    source: "cli",
    archived: false,
    role: "session",
    updatedAt: 1,
    model: "sol",
    effort: "medium",
  });
  const restoring = f.app.resumeHistory("test", "saved-thread", false);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(f.runtime.agents.size).toBe(1);
  release();
  await first;
  await creating;
  await restoring;
  await expect(second).rejects.toThrow("another active");
  expect(calls).toBe(2);
});

test("unrelated project admits while another checkout is preparing", async () => {
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const f = await fixture(async (_program, args) => {
    if (args[2] === "test") {
      entered();
      await gate;
    }
    return {
      stdout: JSON.stringify({
        project: args[2],
        branch: args[3],
        path: args[2] === "test" ? f.repo : join(f.root, "other"),
      }),
      stderr: "",
    };
  });
  const otherPath = join(f.root, "other");
  await mkdir(otherPath);
  f.projects.push({
    alias: "other",
    name: "Other",
    path: otherPath,
    worktree: false,
  });
  const otherOrc = await f.app.createOrc("other", {
    fast: false,
    orc: { model: "sol", effort: "medium" },
  });
  const first = f.app.tool(f.token, "worker_start", {
    ...start,
    branch: "one",
  });
  await started;
  try {
    const second = f.app.tool(
      f.runtime.agents.get(otherOrc.id)!.token,
      "worker_start",
      { ...start, project: "other", branch: "two" },
    );
    const result = await Promise.race([
      second,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("unrelated project waited")), 500),
      ),
    ]);
    expect(
      f.runtime.agents.get((result as { id: string }).id)!.project.path,
    ).toBe(otherPath);
  } finally {
    release();
    await first;
  }
});

if (process.env.GROVE_TEST_CHECKOUT_OG)
  test("real OG candidate opens and resolves isolated ordinary and worktree projects", async () => {
    const candidate = process.env.GROVE_TEST_CHECKOUT_OG;
    if (!candidate)
      throw new Error(
        "Set GROVE_TEST_CHECKOUT_OG to the reviewed task-owned candidate",
      );
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "grove-real-og-")),
    );
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const home = join(root, "home"),
      repo = join(root, "repo"),
      registry = join(home, ".config", "ttal");
    await mkdir(registry, { recursive: true });
    await mkdir(repo);
    const env = {
      HOME: home,
      PATH: "/usr/bin:/bin",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    };
    const git = (...args: string[]) =>
      execFileSync("git", args, { env, stdio: "pipe" }).toString().trim();
    git("-C", repo, "init", "-q", "-b", "main");
    await mkdir(join(repo, ".og"));
    await writeFile(
      join(repo, ".og", "worktree-init.sh"),
      'if [ "$(git branch --show-current)" = "feature/fail" ]; then exit 1; fi\n',
    );
    git("-C", repo, "add", ".og/worktree-init.sh");
    git(
      "-C",
      repo,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "base",
    );
    git(
      "-C",
      repo,
      "update-ref",
      "refs/remotes/origin/main",
      git("-C", repo, "rev-parse", "HEAD"),
    );
    git(
      "-C",
      repo,
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    );
    const writeRegistry = (worktree: boolean) =>
      writeFile(
        join(registry, "projects.toml"),
        `[test]\npath = ${JSON.stringify(repo)}\nremote = "https://example.invalid/a/b.git"\nworktree = ${worktree}\n`,
      );
    await writeRegistry(true);
    const commands: string[] = [];
    const command: ProjectReadCommand = async (_program, args, options) => {
      commands.push(args[1]);
      return exec(candidate, args, { ...options, env });
    };
    const environments = new ProjectEnvironments(
      join(root, "unused"),
      root,
      command,
    );
    const catalogue = JSON.parse(
      (await exec(candidate, ["project", "list", "--json"], { env })).stdout,
    );
    const [project] = projectCatalogue(catalogue.projects);
    expect(project.worktree).toBe(true);
    await expect(
      environments.checkout(project, "feature/one", "resolve"),
    ).rejects.toThrow("Cannot resolve");
    const runtime = new FakeRuntime();
    const app = new Workspace({
      directory: join(root, "state"),
      runtime,
      environments,
      projects: async () => [project],
      reviewerSnapshot: async () => ({ prompt: "Review" }),
      memberPresets: memberPresetsFixtureSync(join(root, "state")),
    });
    cleanup.push(() => app.dispose());
    const orc = await app.createOrc("test", {
      fast: false,
      orc: { model: "sol", effort: "medium" },
    });
    const token = runtime.agents.get(orc.id)!.token;
    await expect(app.tool(token, "worker_start", start)).rejects.toThrow(
      "branch is required",
    );
    const beforeFailed = runtime.agents.size;
    await expect(
      app.tool(token, "worker_start", { ...start, branch: "feature/fail" }),
    ).rejects.toThrow("initialization failed");
    await expect(
      app.tool(token, "reviewer_start", { ...review, branch: "feature/fail" }),
    ).rejects.toThrow("Cannot resolve");
    expect(runtime.agents.size).toBe(beforeFailed);
    const worker = (await app.tool(token, "worker_start", {
      ...start,
      branch: "feature/one",
    })) as { id: string };
    const opened = await environments.checkout(
      project,
      "feature/one",
      "resolve",
    );
    expect(runtime.agents.get(worker.id)!.project.path).toBe(opened.path);
    const reviewer = (await app.tool(token, "reviewer_start", {
      ...review,
      branch: "feature/one",
    })) as { id: string };
    expect(runtime.agents.get(reviewer.id)!.project.path).toBe(opened.path);
    expect(opened).toEqual({
      project: "test",
      branch: "feature/one",
      path: opened.path,
    });
    expect(opened.path).not.toBe(repo);
    expect(
      await environments.resolveWorktree(undefined, opened.path, true),
    ).toEqual({ project: "test", worktree: opened.path });
    expect(
      await environments.checkout(project, "feature/one", "resolve"),
    ).toEqual(opened);
    await writeRegistry(false);
    const ordinary = { ...project, worktree: false };
    const selected = await environments.checkout(
      ordinary,
      "ordinary",
      "prepare",
    );
    expect(selected).toEqual({
      project: "test",
      branch: "ordinary",
      path: repo,
    });
    expect(
      await environments.checkout(ordinary, "ordinary", "resolve"),
    ).toEqual(selected);
    const ordinaryRuntime = new FakeRuntime();
    const ordinaryApp = new Workspace({
      directory: join(root, "ordinary-state"),
      runtime: ordinaryRuntime,
      environments,
      projects: async () => [ordinary],
      memberPresets: memberPresetsFixtureSync(join(root, "ordinary-state")),
    });
    cleanup.push(() => ordinaryApp.dispose());
    const ordinaryOrc = await ordinaryApp.createOrc("test", {
      fast: false,
      orc: { model: "sol", effort: "medium" },
    });
    const ordinaryToken = ordinaryRuntime.agents.get(ordinaryOrc.id)!.token;
    await ordinaryApp.tool(ordinaryToken, "worker_start", {
      ...start,
      branch: "ordinary",
    });
    const prior = commands.length;
    await ordinaryApp.tool(ordinaryToken, "worker_start", {
      ...start,
      branch: "ordinary",
    });
    await expect(
      ordinaryApp.tool(ordinaryToken, "worker_start", {
        ...start,
        branch: "other",
      }),
    ).rejects.toThrow("another active");
    expect(commands.slice(prior)).toEqual([
      "checkout-resolve",
      "checkout-resolve",
    ]);
    expect(git("-C", repo, "branch", "--show-current")).toBe("ordinary");
  }, 20000);
