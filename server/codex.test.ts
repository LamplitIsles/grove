import { timelineView, untilTimeline } from "./timeline-testing";
import { expect, test } from "bun:test";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CodexRuntime } from "./codex";
import { Workspace } from "./workspace";
import { WorkspaceStore } from "./workspace-store";
import type { RuntimeAgent, RuntimeEvent } from "./runtime";

test("fake app-server receives per-input untrusted context on start and steer", async () => {
  const directory = await mkdtemp(join(tmpdir(), "grove-context-wire-"));
  const runtime = new CodexRuntime({
    cwd: directory,
    origin: () => "http://127.0.0.1:9",
    codexPath: fileURLToPath(
      new URL("../tests/fake-codex.mjs", import.meta.url),
    ),
    env: {
      ...Object.fromEntries(
        Object.keys(process.env).map((key) => [key, undefined]),
      ),
      PATH: process.env.PATH,
      HOME: join(directory, "home"),
      CODEX_HOME: join(directory, "codex"),
      TMPDIR: directory,
      XDG_CONFIG_HOME: join(directory, "config"),
      XDG_CACHE_HOME: join(directory, "cache"),
      XDG_DATA_HOME: join(directory, "data"),
      FAKE_SERVER_ROOT: directory,
    },
  });
  try {
    await writeFile(
      join(directory, ".fake-app-server-control.json"),
      JSON.stringify({ hold: true }),
    );
    const agent: RuntimeAgent = {
      id: "fixture",
      token: "fixture",
      role: "orc",
      project: { alias: "fixture", name: "Fixture", path: directory },
      title: "Fixture",
      model: "fixture-model",
      effort: "medium",
      serviceTier: "default",
      state: "idle",
      closed: false,
      questions: [],
      messages: [],
      deliveries: [],
    };
    expect(runtime.connectionState()).toBe("disconnected");
    const opening = runtime.open(agent, () => {});
    await Promise.resolve();
    expect(runtime.connectionState()).toBe("connecting");
    const handle = await opening;
    expect(runtime.connectionState()).toBe("ready");
    await runtime.reloadMcp();
    const turn = await handle.send(
      "first",
      undefined,
      [],
      "first",
      undefined,
      false,
      "Alice metadata",
    );
    await handle.send(
      "second",
      turn,
      [],
      "second",
      undefined,
      false,
      "Bob metadata",
    );
    const requests = (
      await readFile(join(directory, ".fake-app-server-requests.jsonl"), "utf8")
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const turns = requests.filter(
      (request) =>
        request.method === "turn/start" || request.method === "turn/steer",
    );
    expect(
      requests.filter(
        (request) => request.method === "config/mcpServer/reload",
      ),
    ).toHaveLength(1);
    expect(
      requests.find((request) => request.method === "thread/start").params
        .config["mcp_servers.flickgrove"].env.FLICKGROVE_AGENT_TOKEN,
    ).toBe("fixture");
    expect(turns.map((request) => request.method)).toEqual([
      "turn/start",
      "turn/steer",
    ]);
    expect(
      turns.map((request) => Object.values(request.params.additionalContext)),
    ).toEqual([
      [{ kind: "untrusted", value: "Alice metadata" }],
      [{ kind: "untrusted", value: "Bob metadata" }],
    ]);
    expect(turns.map((request) => request.params.input[0].text)).toEqual([
      "first",
      "second",
    ]);
    await handle.close();
  } finally {
    try {
      await runtime.close();
      expect(runtime.connectionState()).toBe("disconnected");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("history uses indexed metadata for both archive states, reads paginated items, and respects writer-lock rejection", async () => {
  const directory = await mkdtemp(join(tmpdir(), "grove-history-wire-"));
  const controlPath = join(directory, ".fake-app-server-control.json");
  const requestPath = join(directory, ".fake-app-server-requests.jsonl");
  const alias = join(directory, "project-alias");
  await symlink(directory, alias);
  const controls = {
    historyThreads: [
      {
        archived: false,
        thread: {
          id: "cli-history",
          cwd: alias,
          source: "cli",
          name: "Reader performance",
          preview: "Investigate slow scrolling",
          model: "fixture-model",
          reasoningEffort: "medium",
        },
      },
      {
        archived: true,
        thread: {
          id: "archived-history",
          cwd: directory,
          source: "cli",
          name: "Old reader",
          preview: "Archived task",
        },
      },
      {
        archived: false,
        thread: {
          id: "different-cwd",
          cwd: join(directory, "other"),
          source: "cli",
          name: "Other reader",
        },
      },
    ],
    historyItems: [
      {
        turnId: "old-turn",
        startedAtMs: 1791251940000,
        completedAtMs: 1791252000000,
        item: {
          type: "userMessage",
          id: "old-user",
          clientId: null,
          content: [
            { type: "text", text: "Original question", text_elements: [] },
          ],
        },
      },
      {
        turnId: "old-turn",
        startedAtMs: 1791252060000,
        completedAtMs: 1791252120000,
        item: {
          type: "agentMessage",
          id: "old-answer",
          text: "Original answer",
          phase: "final_answer",
          delivery: null,
          memoryCitation: null,
        },
      },
      {
        turnId: "old-turn",
        completedAtMs: 1791252150000,
        item: {
          type: "agentMessage",
          id: "old-commentary",
          text: "Completed progress",
          phase: "commentary",
          delivery: null,
          memoryCitation: null,
        },
      },
      {
        turnId: "question-turn",
        completedAtMs: 1791252180000,
        item: {
          type: "agentMessage",
          id: "empty-question-item",
          text: "",
          phase: "commentary",
          delivery: "async",
          memoryCitation: null,
          questions: [{ title: "Native question", options: ["Native option"] }],
        },
      },
    ],
    itemsBackwardsCursor: "0",
    lockedThreads: ["cli-history"],
  };
  await writeFile(controlPath, JSON.stringify(controls));
  const runtime = new CodexRuntime({
    cwd: directory,
    origin: () => "http://127.0.0.1:14318",
    codexPath: fileURLToPath(
      new URL("../tests/fake-codex.mjs", import.meta.url),
    ),
    env: {
      PATH: process.env.PATH!,
      HOME: join(directory, "home"),
      XDG_CONFIG_HOME: join(directory, "config"),
      XDG_DATA_HOME: join(directory, "data"),
      CODEX_HOME: join(directory, "codex-home"),
      FAKE_SERVER_ROOT: directory,
    },
  });
  try {
    expect(
      (await runtime.history(directory)).sessions.map((s) => s.threadId).sort(),
    ).toEqual(["archived-history", "cli-history"]);
    expect((await runtime.historyThread("archived-history")).archived).toBe(
      true,
    );
    expect((await runtime.historyThread("cli-history")).archived).toBe(false);
    expect(
      (await runtime.historyMessages("cli-history")).messages.map(
        (m) => m.text,
      ),
    ).toEqual([
      "Original question",
      "Original answer",
      "Completed progress",
      "",
    ]);
    expect(
      (await runtime.historyMessages("cli-history")).messages.map((m) => m.at),
    ).toEqual([1791251940000, 1791252120000, 1791252150000, 1791252180000]);
    expect(
      (await runtime.historyMessages("cli-history")).messages.map(
        (m) => m.kind,
      ),
    ).toEqual([undefined, "result", "progress", undefined]);
    const original = structuredClone(controls.historyItems);
    controls.historyItems.forEach((entry) => {
      delete (entry as { startedAtMs?: number }).startedAtMs;
      delete (entry as { completedAtMs?: number }).completedAtMs;
    });
    await writeFile(controlPath, JSON.stringify(controls));
    expect(
      (await runtime.historyMessages("cli-history")).messages.map((m) => m.at),
    ).toEqual([0, 0, 0, 0]);
    controls.historyItems[0].completedAtMs = 1791252000000;
    controls.historyItems[0].startedAtMs = -1;
    controls.historyItems[1].startedAtMs = 1791252060000;
    controls.historyItems[1].completedAtMs = 0;
    await writeFile(controlPath, JSON.stringify(controls));
    expect(
      (await runtime.historyMessages("cli-history")).messages.map((m) => m.at),
    ).toEqual([1791252000000, 1791252060000, 0, 0]);
    controls.historyItems = original;
    await writeFile(controlPath, JSON.stringify(controls));
    const agent: RuntimeAgent = {
      id: "imported",
      token: "test-token",
      role: "orc",
      project: { alias: "fixture", name: "Fixture", path: directory },
      title: "Reader",
      model: "",
      effort: "",
      serviceTier: "default",
      state: "idle",
      closed: true,
      threadId: "cli-history",
      questions: [],
      messages: [],
      deliveries: [],
      inheritSettings: true,
    };
    await expect(runtime.open(agent, () => {})).rejects.toThrow(
      "another Codex instance",
    );
    controls.lockedThreads = [];
    await writeFile(controlPath, JSON.stringify(controls));
    const handle = await runtime.open(agent, () => {});
    expect(handle.threadId).toBe("cli-history");
    expect(handle.model).toBe("fixture-model");
    await handle.close();
    const owner = await runtime.historyThread("archived-history");
    const restored = await runtime.open(
      { ...agent, threadId: owner.threadId, restoreArchived: owner.archived },
      () => {},
    );
    await restored.close();
    const requests = (await readFile(requestPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const lists = requests.filter((r) => r.method === "thread/list");
    expect(lists.every((r) => r.params.useStateDbOnly)).toBe(true);
    expect(lists.some((r) => r.params.archived)).toBe(true);
    expect(lists[0].params.sourceKinds).toContain("appServer");
    expect(lists[0].params.sourceKinds).toContain("subAgent");
    expect(
      lists.every(
        (r) =>
          Array.isArray(r.params.modelProviders) &&
          r.params.modelProviders.length === 0,
      ),
    ).toBe(true);
    expect(
      requests.some(
        (r) =>
          r.method === "thread/unarchive" &&
          r.params.threadId === "archived-history",
      ),
    ).toBe(true);
    expect(
      requests.some(
        (r) =>
          r.method === "thread/search" ||
          r.method === "turn/start" ||
          r.method === "thread/name/set",
      ),
    ).toBe(false);
    expect(
      requests
        .filter((r) => r.method === "thread/resume")
        .every(
          (r) =>
            r.params.model === undefined && r.params.serviceTier === undefined,
        ),
    ).toBe(true);
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the SDK adapter initializes isolated role configuration, discovers enabled skills and resumes threads", async () => {
  const directory = await mkdtemp(join(tmpdir(), "flickgrove-sdk-"));
  const argsPath = join(directory, "args.json");
  const runtime = new CodexRuntime({
    cwd: directory,
    origin: () => "http://127.0.0.1:14318",
    codexPath: fileURLToPath(
      new URL("../tests/fake-codex.mjs", import.meta.url),
    ),
    env: {
      ...process.env,
      CODEX_HOME: join(directory, "codex-home"),
      FAKE_SERVER_ROOT: directory,
      FAKE_SERVER_ARGS: argsPath,
    },
  });
  try {
    expect(await runtime.models()).toEqual([
      {
        id: "fixture-model",
        name: "Fixture model",
        efforts: ["medium"],
        defaultEffort: "medium",
        isDefault: true,
        fastTier: "priority",
      },
    ]);
    expect(await runtime.skills(directory)).toEqual([
      {
        name: "review-code",
        description: "Review code and investigate correctness regressions",
        shortDescription: "Review code",
      },
    ]);
    const agent: RuntimeAgent = {
      id: "orc",
      token: "test-token",
      role: "orc",
      project: { alias: "fixture", name: "Fixture", path: directory },
      title: "New session",
      model: "fixture-model",
      effort: "medium",
      serviceTier: "priority",
      state: "idle",
      closed: false,
      questions: [],
      messages: [],
      deliveries: [],
    };
    const events: RuntimeEvent[] = [];
    const completed = Promise.withResolvers<void>();
    const handle = await runtime.open(agent, (event) => {
      events.push(event);
      if (event.type === "completed") completed.resolve();
    });
    const args = JSON.parse(await readFile(argsPath, "utf8")) as string[];
    expect(
      args.some(
        (arg) => arg.includes("test-token") || arg.includes("mcp_servers"),
      ),
    ).toBe(false);
    const requestsAtStart = (
      await readFile(join(directory, ".fake-app-server-requests.jsonl"), "utf8")
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(
      requestsAtStart.find((r) => r.method === "thread/start").params.config,
    ).toMatchObject({
      "agents.enabled": false,
      "features.multi_agent": false,
      "features.multi_agent_v2": false,
      "mcp_servers.flickgrove": {
        command: process.execPath,
        env: {
          FLICKGROVE_AGENT_TOKEN: "test-token",
          FLICKGROVE_ORIGIN: "http://127.0.0.1:14318",
        },
      },
    });
    await handle.send("Build a reader");
    await Promise.race([
      completed.promise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("No completed turn")), 3000),
      ),
    ]);
    expect(events.some((e) => e.type === "working")).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === "item" && e.item.phase === "final_answer" && !!e.item.text,
      ),
    ).toBe(true);
    expect(
      events.find((e) => e.type === "item" && e.item.id === "async-question"),
    ).toMatchObject({
      type: "item",
      item: {
        delivery: "async",
        questions: [
          {
            question: "Which color?",
            options: [{ label: "Blue" }, { label: "Green" }],
          },
          { question: "Any context?" },
        ],
      },
    });
    const title = await handle.title("Build a reader");
    expect(title).toBeTruthy();
    expect(title).not.toBe("New session");
    const beforeRename = events.filter((e) => e.type === "working").length;
    await handle.rename("Manually named in Grove");
    expect(await runtime.readTitle(handle.threadId)).toBe(
      "Manually named in Grove",
    );
    expect(events.filter((e) => e.type === "working")).toHaveLength(
      beforeRename,
    );
    await writeFile(
      join(directory, ".fake-app-server-control.json"),
      JSON.stringify({ failRename: true }),
    );
    await expect(handle.rename("Rejected name")).rejects.toThrow(
      "fixture rename rejected",
    );
    expect(await runtime.readTitle(handle.threadId)).toBe(
      "Manually named in Grove",
    );
    await writeFile(
      join(directory, ".fake-app-server-control.json"),
      JSON.stringify({ holdTitle: true }),
    );
    const generating = handle.title("A competing generated name");
    const cancelled = generating.then(
      () => false,
      () => true,
    );
    for (let i = 0; i < 100; i++) {
      const log = await readFile(
        join(directory, ".fake-app-server-requests.jsonl"),
        "utf8",
      );
      if (
        log
          .split("\n")
          .filter(
            (line) =>
              line.includes('"method":"turn/start"') &&
              line.includes("title-thread-fake"),
          ).length >= 2
      )
        break;
      await Bun.sleep(10);
      if (i === 99) throw new Error("Title generation did not start");
    }
    await handle.rename("Manual name wins");
    expect(await cancelled).toBe(true);
    await writeFile(join(directory, ".fake-app-server-control.json"), "{}");
    expect(await runtime.readTitle(handle.threadId)).toBe("Manual name wins");
    await handle.close();
    const resumed = await runtime.open(
      { ...agent, threadId: handle.threadId },
      () => {},
    );
    expect(resumed.threadId).toBe(handle.threadId);
    expect(resumed.threadName).toBe("Manual name wins");
    expect(await runtime.readTitle(resumed.threadId)).toBe("Manual name wins");
    await resumed.close();
    const requests = (
      await readFile(join(directory, ".fake-app-server-requests.jsonl"), "utf8")
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(
      requests.find(
        (r) =>
          r.method === "turn/start" && r.params.threadId === handle.threadId,
      ).params.serviceTier,
    ).toBeUndefined();
    expect(
      requests.some(
        (r) =>
          r.method === "thread/resume" && r.params.threadId === handle.threadId,
      ),
    ).toBe(true);
    expect(
      requests.find((r) => r.method === "thread/start" && !r.params.ephemeral)
        .params,
    ).toMatchObject({
      model: "fixture-model",
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      serviceTier: "priority",
    });
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 10000);

async function wireWorkspace(directory: string, env: NodeJS.ProcessEnv = {}) {
  const runtime = new CodexRuntime({
    cwd: directory,
    origin: () => "http://127.0.0.1:14318",
    codexPath: fileURLToPath(
      new URL("../tests/fake-codex.mjs", import.meta.url),
    ),
    env: {
      ...process.env,
      CODEX_HOME: join(directory, "codex-home"),
      FAKE_SERVER_ROOT: directory,
      ...env,
    },
  });
  const app = new Workspace({
    directory: join(directory, "state"),
    runtime,
    projects: async () => [
      { alias: "fixture", name: "Fixture", path: directory },
    ],
  });
  return { app, runtime };
}

async function requests(directory: string) {
  return (
    await readFile(join(directory, ".fake-app-server-requests.jsonl"), "utf8")
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

test("real expected-turn mismatch wording retries steer on the current turn", async () => {
  const directory = await mkdtemp(join(tmpdir(), "flickgrove-stale-wire-"));
  await writeFile(
    join(directory, ".fake-app-server-control.json"),
    JSON.stringify({ hold: true }),
  );
  const { app, runtime } = await wireWorkspace(directory, {
    FAKE_STEER_MISMATCH_COUNT: "1",
  });
  try {
    const a = await app.createOrc("fixture");
    await app.send(a.id, "Begin", "first");
    const turnId = app.detail(a.id).turnId;
    await app.send(a.id, "Follow up", "second");
    expect(app.detail(a.id).deliveries.at(-1)?.status).toBe("sent");
    const log = (await requests(directory)).filter(
      (r) => r.params?.threadId === app.detail(a.id).threadId,
    );
    expect(log.filter((r) => r.method === "turn/start")).toHaveLength(1);
    expect(
      log
        .filter((r) => r.method === "turn/steer")
        .map((r) => r.params.expectedTurnId),
    ).toEqual([turnId, turnId]);
  } finally {
    app.dispose();
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 10000);

test("app-server exit stops Working and an explicit message resumes the same thread without replay", async () => {
  const directory = await mkdtemp(join(tmpdir(), "flickgrove-crash-wire-"));
  const { app, runtime } = await wireWorkspace(directory, {
    FAKE_EXIT_AFTER_ACCEPT: "true",
  });
  try {
    const a = await app.createOrc("fixture");
    const disconnected = Promise.withResolvers<void>();
    const unsubscribe = app.subscribe(() => {
      if (app.detail(a.id).state === "error") disconnected.resolve();
    });
    await app.send(a.id, "Begin", "first");
    const threadId = app.detail(a.id).threadId;
    await Promise.race([
      disconnected.promise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Exit was not surfaced")), 3000),
      ),
    ]);
    unsubscribe();
    expect(app.detail(a.id)).toMatchObject({ state: "error", threadId });
    expect(app.detail(a.id).turnId).toBeUndefined();
    expect(app.detail(a.id).error).toContain("disconnected");
    await app.send(a.id, "Resume explicitly", "second");
    expect(app.detail(a.id).deliveries.at(-1)?.status).toBe("sent");
    const log = await requests(directory);
    expect(
      log.some(
        (r) => r.method === "thread/resume" && r.params.threadId === threadId,
      ),
    ).toBe(true);
    expect(
      log
        .filter(
          (r) => r.method === "turn/start" && r.params.threadId === threadId,
        )
        .map((r) => r.params.input[0].text),
    ).toEqual(["Begin", "Resume explicitly"]);
  } finally {
    app.dispose();
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 10000);

test("official wire interruption confirms the observed turn and weekly reads canonical 10080-minute account windows", async () => {
  const directory = await mkdtemp(join(tmpdir(), "grove-controls-sdk-"));
  const control = join(directory, "control.json");
  // This fixture's control and Codex home are exclusively test-owned.
  await writeFile(control, JSON.stringify({ hold: true }));
  const runtime = new CodexRuntime({
    cwd: directory,
    origin: () => "http://127.0.0.1:14318",
    codexPath: fileURLToPath(
      new URL("../tests/fake-codex.mjs", import.meta.url),
    ),
    env: {
      ...process.env,
      CODEX_HOME: join(directory, "codex-home"),
      FAKE_SERVER_ROOT: directory,
      FAKE_SERVER_CONTROL: control,
    },
  });
  try {
    expect((await runtime.weekly()).remaining).toBe(72);
    await writeFile(
      control,
      JSON.stringify({ hold: true, weeklyPrimary: true, weeklyUsed: 120 }),
    );
    expect((await runtime.weekly()).remaining).toBe(0);
    await writeFile(
      control,
      JSON.stringify({ hold: true, weeklyPrimary: true, weeklyUsed: -5 }),
    );
    expect((await runtime.weekly()).remaining).toBe(100);
    await writeFile(
      control,
      JSON.stringify({ hold: true, weeklyMissing: true }),
    );
    expect((await runtime.weekly()).remaining).toBeNull();
    const agent: RuntimeAgent = {
      id: "orc",
      token: "fixture",
      role: "orc",
      project: { alias: "fixture", name: "Fixture", path: directory },
      title: "Fixture",
      model: "fixture-model",
      effort: "medium",
      serviceTier: "default",
      state: "idle",
      closed: false,
      questions: [],
      messages: [],
      deliveries: [],
    };
    const events: RuntimeEvent[] = [];
    const handle = await runtime.open(agent, (event) => events.push(event));
    const turnId = await handle.send("Work");
    await handle.interrupt(turnId);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toContainEqual({
      type: "completed",
      turnId,
      status: "interrupted",
      error: undefined,
      errorKind: undefined,
      threadId: handle.threadId,
    });
    await expect(handle.interrupt(turnId)).rejects.toThrow();
    const requests = (
      await readFile(join(directory, ".fake-app-server-requests.jsonl"), "utf8")
    )
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s));
    expect(
      requests
        .filter((r) => r.method === "turn/interrupt")
        .every(
          (r) =>
            r.params.turnId === turnId && r.params.threadId === handle.threadId,
        ),
    ).toBe(true);
    await handle.close();
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("native isolated process reads validated localImage on start and steer exactly once; original history membership only", async () => {
  const directory = await mkdtemp(join(tmpdir(), "grove-native-images-"));
  const runtime = new CodexRuntime({
    cwd: directory,
    origin: () => "http://fixture.invalid",
    codexPath: fileURLToPath(
      new URL("../tests/fake-codex.mjs", import.meta.url),
    ),
    env: {
      ...Object.fromEntries(
        Object.keys(process.env).map((key) => [key, undefined]),
      ),
      PATH: process.env.PATH,
      HOME: join(directory, "home"),
      CODEX_HOME: join(directory, "codex-home"),
      FAKE_SERVER_ROOT: directory,
    },
  });
  const workspace = new Workspace({
    directory: join(directory, "workspace"),
    runtime,
    projects: async () => [
      { alias: "fixture", name: "Fixture", path: directory },
    ],
  });
  try {
    await writeFile(
      join(directory, ".fake-app-server-control.json"),
      JSON.stringify({ hold: true }),
    );
    const { default: sharp } = await import("sharp");
    const file = new File(
      [
        await sharp({
          create: { width: 20, height: 10, channels: 4, background: "blue" },
        })
          .png()
          .toBuffer(),
      ],
      "fixture.png",
    );
    const agent = await workspace.createOrc("fixture", {
      fast: false,
      orc: { model: "fixture-model", effort: "medium" },
    });
    const images = await workspace.images.upload(agent.id, "start", "", [file]);
    await workspace.send(agent.id, "", "start", images);
    const more = await workspace.images.upload(agent.id, "steer", "caption", [
      file,
    ]);
    await workspace.send(agent.id, "caption", "steer", more);
    workspace.lookup(agent.id, "start");
    workspace.lookup(agent.id, "steer");
    await workspace.send(agent.id, "caption", "steer", more);
    const reads = (
      await readFile(join(directory, ".fake-image-reads.jsonl"), "utf8")
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(reads).toHaveLength(2);
    expect(
      reads.every((r) => r.threadId === workspace.detail(agent.id).threadId),
    ).toBe(true);
    const requests = (
      await readFile(join(directory, ".fake-app-server-requests.jsonl"), "utf8")
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const turns = requests.filter(
      (r) => r.method === "turn/start" || r.method === "turn/steer",
    );
    expect(turns).toHaveLength(2);
    expect(turns[0].params.input[0].type).toBe("localImage");
    expect(turns[1].params.input.map((i: { type: string }) => i.type)).toEqual([
      "text",
      "localImage",
    ]);
    const history = await runtime.historyMessages(
      workspace.detail(agent.id).threadId!,
    );
    const image = history.messages.find((m) => m.images?.length)!.images![0];
    expect(await runtime.historyImage("other-thread", image.id)).toBeNull();
    expect(
      await runtime.historyImage(
        workspace.detail(agent.id).threadId!,
        "invalid",
      ),
    ).toBeNull();
    expect(
      await runtime.historyImage(
        workspace.detail(agent.id).threadId!,
        image.id,
      ),
    ).not.toBeNull();
    const heic = await readFile(
      new URL("./fixtures/attachment-orientation-6.heic", import.meta.url),
    );
    const reservation = await workspace.reserveSubmission(agent.id);
    workspace.beginAttachments(agent.id, reservation.operationId, {
      text: "heic",
      mode: "direct",
      attachments: [{ kind: "image", name: "phone.heic", bytes: heic.length }],
    });
    await workspace.putAttachment(
      agent.id,
      reservation.operationId,
      0,
      new ReadableStream({
        start(c) {
          c.enqueue(heic);
          c.close();
        },
      }),
    );
    const prepared = await workspace.completeAttachments(
      agent.id,
      reservation.operationId,
    );
    await workspace.send(
      agent.id,
      "heic",
      reservation.operationId,
      prepared.images,
      undefined,
      true,
      undefined,
      undefined,
      false,
      prepared.files,
    );
    const latest = (
      await readFile(join(directory, ".fake-app-server-requests.jsonl"), "utf8")
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((r) => r.method === "turn/steer")
      .at(-1);
    const local = latest.params.input.find(
      (item: { type: string }) => item.type === "localImage",
    );
    const converted = await sharp(local.path).metadata();
    expect([converted.width, converted.height]).toEqual([1200, 800]);
    expect(["png", "jpeg", "webp", "gif"]).toContain(converted.format);
  } finally {
    workspace.dispose();
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("isolated app-server wire reads a multi-megabyte native page and oversized body through bounded Workspace pages", async () => {
  const directory = await mkdtemp(join(tmpdir(), "grove-large-native-wire-"));
  const runtime = new CodexRuntime({
    cwd: directory,
    origin: () => "http://fixture.invalid",
    codexPath: fileURLToPath(
      new URL("../tests/fake-codex.mjs", import.meta.url),
    ),
    env: {
      PATH: process.env.PATH,
      HOME: join(directory, "user-home"),
      CODEX_HOME: join(directory, "codex-home"),
      FAKE_SERVER_ROOT: directory,
    },
  });
  const app = new Workspace({
    directory,
    runtime,
    projects: async () => [{ alias: "wire", name: "Wire", path: directory }],
  });
  try {
    const a = await app.createOrc("wire", {
      fast: false,
      orc: { model: "fixture-model", effort: "medium" },
    });
    // Populate only after the first native input; thread/start itself is empty.
    await app.send(a.id, "Establish native history", "wire-initial-input");
    const texts = Array.from(
      { length: 42 },
      (_, i) =>
        `Original native ${i} ` + '内容"'.repeat(i === 40 ? 350_000 : 16_000),
    );
    await writeFile(
      join(directory, ".fake-app-server-control.json"),
      JSON.stringify({
        historyItems: texts.map((text, i) => ({
          turnId: "huge-turn",
          item: {
            type: "agentMessage",
            id: `wire-${i}`,
            text,
            phase: "final_answer",
            delivery: null,
            memoryCitation: null,
          },
        })),
      }),
    );
    const collected: import("../src/contracts").Message[] = [];
    let cursor: string | undefined;
    do {
      const page = await app.agentHistory(a.id, cursor);
      expect(
        new TextEncoder().encode(JSON.stringify(page)).length,
      ).toBeLessThanOrEqual(1024 * 1024);
      collected.unshift(...page.messages);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(collected.map((m) => m.id)).toEqual(
      texts.map((_, i) => `wire-${i}`),
    );
    expect(collected.find((m) => m.id === "wire-40")?.bodyRef).toBe("wire-40");
    expect(await app.messageBody(a.id, "wire-40")).toBe(texts[40]);
    app.startTimeline();
    await untilTimeline(() => timelineView(app, a.id).status === "ready");
    const native = timelineView(app, a.id).messages.filter((m) =>
      m.id.startsWith("wire-"),
    );
    expect(native.map((m) => m.text)).toEqual(texts);
    expect(native.every((m) => !m.bodyRef)).toBe(true);
    const events = app.store.queueEventsAfter(0, 100);
    const large = events.find(
      (e) =>
        "timeline" in e.change &&
        e.change.timeline?.upsert.some(
          (row) => row.item.id === "wire-40" && row.item.text === texts[40],
        ),
    )!;
    expect(app.store.syncPage(large.sequence - 1)).toHaveLength(1);
  } finally {
    app.dispose();
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);

test("new opens await native naming; failed and unknown saves never publish a handle or replay", async () => {
  for (const mode of [
    "success",
    "failRename",
    "disconnectRename",
    "holdRename",
    "loseRenameAck",
  ]) {
    const directory = await mkdtemp(join(tmpdir(), "grove-empty-save-"));
    const controls = join(directory, ".fake-app-server-control.json");
    const requests = async () =>
      (
        await readFile(
          join(directory, ".fake-app-server-requests.jsonl"),
          "utf8",
        )
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    const runtime = new CodexRuntime({
      cwd: directory,
      origin: () => "http://127.0.0.1:1",
      codexPath: fileURLToPath(
        new URL("../tests/fake-codex.mjs", import.meta.url),
      ),
      env: {
        PATH: process.env.PATH,
        HOME: join(directory, "home"),
        CODEX_HOME: join(directory, "codex"),
        XDG_CONFIG_HOME: join(directory, "config"),
        XDG_DATA_HOME: join(directory, "data"),
        FAKE_SERVER_ROOT: directory,
      },
    });
    const app = new Workspace({
      directory: join(directory, "workspace"),
      runtime,
      projects: async () => [
        { alias: "owned", name: "Owned", path: directory },
      ],
    });
    try {
      await writeFile(controls, JSON.stringify({ [mode]: true }));
      if (mode === "success") {
        const created = await app.createOrc("owned");
        expect(await runtime.readTitle(created.threadId!)).toBe(created.title);
        const before = await requests();
        expect(
          before
            .filter((r) => r.method === "thread/name/set")
            .map((r) => r.params),
        ).toEqual([{ threadId: created.threadId, name: created.title }]);
        expect(
          before.findIndex((r) => r.method === "thread/name/set"),
        ).toBeGreaterThan(before.findIndex((r) => r.method === "thread/start"));
      } else {
        await expect(app.createOrc("owned")).rejects.toThrow();
        expect(app.snapshot().agents).toHaveLength(0);
        const calls = await requests();
        expect(
          calls.filter((r) => r.method === "thread/name/set"),
        ).toHaveLength(1);
        expect(calls.filter((r) => r.method === "thread/start")).toHaveLength(
          1,
        );
        expect(
          calls.some((r) => ["turn/start", "thread/resume"].includes(r.method)),
        ).toBe(false);
        if (mode === "loseRenameAck") {
          const state = JSON.parse(
            await readFile(
              join(directory, ".fake-app-server-state.json"),
              "utf8",
            ),
          );
          const id = calls.find((r) => r.method === "thread/name/set").params
            .threadId;
          expect(state.threads[id].threadName).toBe("New session");
        }
        if (mode !== "disconnectRename")
          expect(
            calls.filter((r) => r.method === "thread/unsubscribe"),
          ).toHaveLength(1);
      }
    } finally {
      app.dispose();
      await runtime.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
}, 30000);

test("follow-up waits for native turn completion before turn/start", async () => {
  const directory = await mkdtemp(join(tmpdir(), "grove-follow-up-wire-"));
  const control = join(directory, ".fake-app-server-control.json");
  await writeFile(control, JSON.stringify({ hold: true }));
  const runtime = new CodexRuntime({
    cwd: directory,
    origin: () => "http://127.0.0.1:14318",
    codexPath: fileURLToPath(
      new URL("../tests/fake-codex.mjs", import.meta.url),
    ),
    env: {
      PATH: process.env.PATH!,
      HOME: join(directory, "home"),
      XDG_CONFIG_HOME: join(directory, "config"),
      XDG_DATA_HOME: join(directory, "data"),
      CODEX_HOME: join(directory, "codex-home"),
      FAKE_SERVER_ROOT: directory,
    },
  });
  const app = new Workspace({
    directory: join(directory, "state"),
    runtime,
    projects: async () => [
      { alias: "fixture", name: "Fixture", path: directory },
    ],
  });
  try {
    const a = await app.createOrc("fixture");
    await app.send(a.id, "first", "first");
    await app.enqueueFollowUp(a.id, "next", "next");
    await app.send(a.id, "steer", "steer");
    const threadId = app.detail(a.id).threadId;
    const before = (await requests(directory)).filter(
      (r) => r.params?.threadId === threadId,
    );
    expect(before.filter((r) => r.method === "turn/start")).toHaveLength(1);
    expect(before.filter((r) => r.method === "turn/steer")).toHaveLength(1);
    expect(app.lookupFollowUp(a.id, "next")?.status).toBe("waiting");
    await writeFile(control, JSON.stringify({ hold: false }));
    for (
      let i = 0;
      i < 400 && app.lookupFollowUp(a.id, "next")?.status !== "sent";
      i++
    )
      await Bun.sleep(5);
    expect(app.lookupFollowUp(a.id, "next")?.status).toBe("sent");
    const after = (await requests(directory)).filter(
      (r) => r.params?.threadId === threadId,
    );
    expect(
      after
        .filter((r) => r.method === "turn/start")
        .map((r) => r.params.input[0].text),
    ).toEqual(["first", "next"]);
    expect(after.filter((r) => r.method === "turn/steer")).toHaveLength(1);
  } finally {
    app.dispose();
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 10000);

test("native inspection pages by client ID and requires both terminal turn and idle thread", async () => {
  const directory = await mkdtemp(join(tmpdir(), "grove-inspect-wire-"));
  const control = join(directory, ".fake-app-server-control.json");
  await writeFile(control, JSON.stringify({ hold: true }));
  const runtime = new CodexRuntime({
    cwd: directory,
    origin: () => "http://127.0.0.1:14318",
    codexPath: fileURLToPath(
      new URL("../tests/fake-codex.mjs", import.meta.url),
    ),
    env: {
      PATH: process.env.PATH!,
      HOME: join(directory, "home"),
      XDG_CONFIG_HOME: join(directory, "config"),
      XDG_DATA_HOME: join(directory, "data"),
      CODEX_HOME: join(directory, "codex-home"),
      FAKE_SERVER_ROOT: directory,
    },
  });
  const agent: RuntimeAgent = {
    id: "owned",
    token: "fixture",
    role: "orc",
    project: { alias: "fixture", name: "Fixture", path: directory },
    title: "Fixture",
    model: "fixture-model",
    effort: "medium",
    serviceTier: "default",
    state: "idle",
    closed: false,
    questions: [],
    messages: [],
    deliveries: [],
  };
  const events: RuntimeEvent[] = [];
  try {
    const handle = await runtime.open(agent, (event) => events.push(event));
    const turnId = await handle.send("original", undefined, [], "operation");
    const target = {
      turnId,
      item: {
        type: "userMessage",
        id: "native-input",
        clientId: "operation",
        content: [{ type: "text", text: "original", text_elements: [] }],
      },
    };
    const filler = Array.from({ length: 105 }, (_, i) => ({
      turnId,
      item: {
        type: "agentMessage",
        id: `filler-${i}`,
        text: "progress",
        phase: "commentary",
        delivery: null,
        memoryCitation: null,
      },
    }));
    await writeFile(
      control,
      JSON.stringify({ hold: true, historyItems: [target, ...filler] }),
    );
    const before = await requests(directory);
    const active = await handle.inspectFollowUp!("operation");
    expect(active).toMatchObject({ accepted: true, settled: false, turnId });
    const inspected = await requests(directory);
    expect(
      inspected.filter((r) => r.method === "thread/items/list").length -
        before.filter((r) => r.method === "thread/items/list").length,
    ).toBe(2);
    expect(inspected.filter((r) => r.method === "turn/start")).toHaveLength(1);
    // Codex can project an unfinished historical turn as interrupted when its
    // own server is idle, without proving a previous server stopped.
    await writeFile(
      control,
      JSON.stringify({
        hold: true,
        historyItems: [target, ...filler],
        projectInterrupted: true,
      }),
    );
    expect(await handle.inspectFollowUp!("operation")).toMatchObject({
      accepted: true,
      settled: false,
      turnId,
    });
    await writeFile(
      control,
      JSON.stringify({
        hold: true,
        historyItems: [target, ...filler],
        turnListError: true,
      }),
    );
    expect(await handle.inspectFollowUp!("operation")).toMatchObject({
      accepted: true,
      settled: false,
      turnId,
    });
    const withoutIdentity = {
      ...target,
      item: { ...target.item, clientId: null },
    };
    await writeFile(
      control,
      JSON.stringify({
        hold: true,
        historyItems: [withoutIdentity, ...filler],
      }),
    );
    expect(await handle.inspectFollowUp!("operation")).toMatchObject({
      accepted: false,
      settled: false,
    });
    await writeFile(
      control,
      JSON.stringify({ hold: true, historyItems: [target.item] }),
    );
    expect(await handle.inspectFollowUp!("operation")).toMatchObject({
      accepted: true,
      settled: false,
    });
    await writeFile(
      control,
      JSON.stringify({ hold: true, itemsUnsupported: true }),
    );
    await expect(handle.inspectFollowUp!("operation")).rejects.toThrow();
    await writeFile(
      control,
      JSON.stringify({ hold: false, historyItems: [target, ...filler] }),
    );
    for (
      let i = 0;
      i < 400 &&
      !events.some((e) => e.type === "completed" && e.turnId === turnId);
      i++
    )
      await Bun.sleep(5);
    expect(await handle.inspectFollowUp!("operation")).toMatchObject({
      accepted: true,
      settled: true,
      completed: true,
      turnId,
    });
    await writeFile(
      control,
      JSON.stringify({
        hold: false,
        historyItems: [target, ...filler],
        historyThreads: [
          {
            thread: {
              id: handle.threadId,
              status: { type: "active", activeFlags: [] },
            },
          },
        ],
      }),
    );
    expect(await handle.inspectFollowUp!("operation")).toMatchObject({
      accepted: true,
      settled: false,
      turnId,
    });
    const finalLog = await requests(directory);
    expect(finalLog.filter((r) => r.method === "turn/start")).toHaveLength(1);
    await handle.close();
    await writeFile(
      control,
      JSON.stringify({ hold: false, historyItems: [target, ...filler] }),
    );
    const stateDir = join(directory, "state");
    await mkdir(stateDir);
    const store = new WorkspaceStore(join(stateDir, "workspace.sqlite"));
    store.track(
      {
        ...agent,
        threadId: handle.threadId,
        state: "error",
        turnEnded: false,
        followUpPaused: true,
        deliveries: [
          {
            id: "operation",
            mode: "follow_up",
            source: "user",
            status: "uncertain",
            text: "original",
            questionIds: [],
            at: 1,
          },
          {
            id: "later",
            mode: "follow_up",
            source: "user",
            status: "waiting",
            text: "next",
            questionIds: [],
            at: 2,
          },
        ],
      },
      true,
    );
    store.flush();
    store.close();
    const app = new Workspace({
      directory: stateDir,
      runtime,
      projects: async () => [agent.project],
    });
    try {
      await app.reconcileSettings(agent.id);
      const result = await app.inspectFollowUp(agent.id, "operation");
      expect(result).toMatchObject({
        admission: "accepted",
        canContinue: true,
        reason: "ready",
      });
      expect(
        (await requests(directory)).filter((r) => r.method === "turn/start"),
      ).toHaveLength(1);
      await app.resumeFollowUps(agent.id);
      for (
        let i = 0;
        i < 400 && app.lookupFollowUp(agent.id, "later")?.status !== "sent";
        i++
      )
        await Bun.sleep(5);
      expect(app.lookupFollowUp(agent.id, "later")?.status).toBe("sent");
      const starts = (await requests(directory)).filter(
        (r) => r.method === "turn/start",
      );
      expect(starts.map((r) => r.params.input[0].text)).toEqual([
        "original",
        "next",
      ]);
    } finally {
      app.dispose();
    }
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 10000);
