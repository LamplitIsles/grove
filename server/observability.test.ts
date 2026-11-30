import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const main = fileURLToPath(new URL("./main.ts", import.meta.url));
const mixed = fileURLToPath(new URL("./mixed-runtime.ts", import.meta.url));
const logModule = fileURLToPath(new URL("./log.ts", import.meta.url));
const codexModule = fileURLToPath(new URL("./codex.ts", import.meta.url));
const envFor = (dir: string) => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: join(dir, "home"),
  CODEX_HOME: join(dir, "codex"),
  PI_CODING_AGENT_DIR: join(dir, "pi"),
  XDG_CONFIG_HOME: join(dir, "config"),
  XDG_DATA_HOME: join(dir, "data"),
  XDG_CACHE_HOME: join(dir, "cache"),
  TMPDIR: dir,
});
const until = async (f: () => Promise<boolean>) => {
  for (let i = 0; i < 300; i++) {
    if (await f()) return;
    await Bun.sleep(20);
  }
  throw new Error("fixture timed out");
};
const read = async (path: string) =>
  await readFile(path, "utf8").catch(() => "");
const records = (s: string) =>
  s
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  test(`real isolated service emits visible JSON and exits on ${signal}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "grove-observe-"));
    const output = join(dir, "stderr");
    const reservation = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(),
    });
    const port = reservation.port;
    reservation.stop();
    const child = Bun.spawn(
      [
        process.execPath,
        main,
        "--port",
        String(port),
        ...(signal === "SIGINT"
          ? ["--origin", `http://127.0.0.1:${port}`]
          : []),
        "--state",
        join(dir, "state"),
        "--config",
        join(dir, "config/config.toml"),
      ],
      {
        env: envFor(dir),
        stdout: "pipe",
        stderr: Bun.file(output),
      },
    );
    try {
      await until(
        async () =>
          (await read(output)).includes('"server.started"') ||
          child.exitCode !== null,
      );
      expect(child.exitCode).toBeNull();
      child.kill(signal);
      expect(await child.exited).toBe(0);
      const stdout = await new Response(child.stdout).text();
      expect(stdout).toBe("");
      const rows = records(await read(output));
      expect(
        rows.every(
          (row) =>
            typeof row.level === "string" &&
            typeof row.time === "string" &&
            row.pid === child.pid,
        ),
      ).toBe(true);
      expect(rows.find((row) => row.event === "server.started")).toMatchObject({
        origin:
          signal === "SIGINT"
            ? `http://127.0.0.1:${port}`
            : `http://localhost:${port}`,
      });
      expect(
        rows.find((row) => row.event === "shutdown.started"),
      ).toMatchObject({
        signal,
        codexConnectionState: "disconnected",
        codexMcpReloads: 0,
        piOpenSessions: 0,
        piMcpReloads: 0,
      });
      for (const phase of [
        "http.stop",
        "workspace.prepare",
        "codex.close",
        "pi.close",
        "auth.close",
        "workspace.dispose",
      ]) {
        expect(
          rows
            .filter(
              (row) => row.event === "shutdown.phase" && row.phase === phase,
            )
            .map((row) => row.status),
        ).toEqual(["start", "complete"]);
      }
      expect(rows.at(-1).event).toBe("shutdown.complete");
      expect(JSON.stringify(rows)).not.toContain(dir);
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
        await child.exited;
      }
      await rm(dir, { recursive: true, force: true });
    }
  }, 15000);
}

test("parallel phases are visible before a blocked close, and failures omit native errors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grove-observe-phases-"));
  const script = join(dir, "probe.ts"),
    output = join(dir, "stderr");
  await writeFile(
    script,
    `import { MixedRuntime } from ${JSON.stringify(mixed)};\nimport { shutdownPhase } from ${JSON.stringify(logModule)};\nconst codex = { closeForShutdown: async () => false };\nconst pi = { close: async () => new Promise(() => {}) };\nvoid new MixedRuntime(codex as any, pi as any).closeForShutdown();\nvoid shutdownPhase("fixture.failure", () => { throw new Error("SECRET /private/path native stderr"); }).catch(() => {});\nsetInterval(() => {}, 1000);\n`,
  );
  const child = Bun.spawn([process.execPath, script], {
    env: envFor(dir),
    stdout: "pipe",
    stderr: Bun.file(output),
  });
  try {
    await until(async () =>
      (await read(output)).includes('"fixture.failure","status":"failed"'),
    );
    const text = await read(output),
      rows = records(text);
    expect(
      rows.filter((r) => r.phase === "codex.close").map((r) => r.status),
    ).toEqual(["start", "failed"]);
    expect(
      rows.filter((r) => r.phase === "pi.close").map((r) => r.status),
    ).toEqual(["start"]);
    expect(
      rows.find((r) => r.phase === "fixture.failure" && r.status === "failed")
        .durationMs,
    ).toBeGreaterThanOrEqual(0);
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("/private/path");
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    await rm(dir, { recursive: true, force: true });
  }
});

test("invalid advertised origins fail without exposing input or starting the server", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grove-observe-origin-"));
  const invalid = [
    "http://user:SECRET@localhost:4318",
    "http://localhost:4318/SECRET",
    "http://localhost:4318?token=SECRET",
    "http://localhost:4318#SECRET",
    "SECRET not a URL",
    "file:///SECRET",
  ];
  try {
    for (const origin of invalid) {
      const child = Bun.spawn(
        [
          process.execPath,
          main,
          "--origin",
          origin,
          "--state",
          join(dir, "state"),
          "--config",
          join(dir, "config/config.toml"),
        ],
        { env: envFor(dir), stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(code).not.toBe(0);
      expect(stdout).toBe("");
      expect(stderr).not.toContain("SECRET");
      expect(stderr).not.toContain('"server.started"');
    }
    expect(await Bun.file(join(dir, "state/workspace.sqlite")).exists()).toBe(
      false,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);

test("a swallowed Codex close error is reported as failure without native text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grove-observe-codex-"));
  const script = join(dir, "probe.ts");
  try {
    await writeFile(
      script,
      `import { CodexRuntime } from ${JSON.stringify(codexModule)};\nimport { MixedRuntime } from ${JSON.stringify(mixed)};\nconst codex = new CodexRuntime({cwd: ".", origin: () => "http://127.0.0.1"});\nconst failingClient = () => Promise.resolve({close: async () => {throw new Error("SECRET /private/path");}});\n(codex as any).managed = failingClient();\nawait new MixedRuntime(codex, {close: async () => {}} as any).closeForShutdown();\n(codex as any).managed = failingClient();\nconsole.log(JSON.stringify({normalCloseReturnsUndefined: (await codex.close()) === undefined}));\n`,
    );
    const child = Bun.spawn([process.execPath, script], {
      env: envFor(dir),
      stdout: "pipe",
      stderr: "pipe",
    });
    const stderr = await new Response(child.stderr).text();
    const stdout = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ normalCloseReturnsUndefined: true });
    const rows = records(stderr);
    expect(rows.filter((r) => r.event === "runtime.release")).toEqual([
      expect.objectContaining({ backend: "codex", status: "failed" }),
      expect.objectContaining({ backend: "codex", status: "failed" }),
    ]);
    expect(
      rows.filter((r) => r.phase === "codex.close").map((r) => r.status),
    ).toEqual(["start", "failed"]);
    expect(stderr).not.toContain("SECRET");
    expect(stderr).not.toContain("/private/path");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("auth CLI stdout stays parseable JSON", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grove-observe-auth-"));
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        main,
        "--auth",
        "users",
        "--state",
        join(dir, "state"),
        "--config",
        join(dir, "config/config.toml"),
      ],
      { env: envFor(dir), stdout: "pipe", stderr: "pipe" },
    );
    const stdout = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(Array.isArray(JSON.parse(stdout))).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const scenario of ["blocked", "failed"] as const) {
  test(`real shutdown ${scenario} reports the affected phase without sensitive error text`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "grove-observe-entry-"));
    const output = join(dir, "stderr"),
      boot = join(dir, "boot.ts");
    const injection =
      scenario === "blocked"
        ? `codexRuntime.closeForShutdown = async () => new Promise(() => { setInterval(() => {}, 1000); });`
        : `codexRuntime.closeForShutdown = async () => { throw new Error("SECRET /private/path native stderr"); };`;
    await writeFile(
      boot,
      `const target = ${JSON.stringify(main)};\nBun.plugin({name: "owned fixture", setup(build) { build.onLoad({filter: /server\\/main\\.ts$/}, async ({path}) => ({contents: (await Bun.file(path).text()) + ${JSON.stringify(`\n${injection}\n`)}, loader: "ts"})); }});\nawait import(target);\n`,
    );
    const reservation = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(),
    });
    const port = reservation.port;
    reservation.stop();
    const child = Bun.spawn(
      [
        process.execPath,
        boot,
        "--port",
        String(port),
        "--state",
        join(dir, "state"),
        "--config",
        join(dir, "config/config.toml"),
      ],
      { env: envFor(dir), stdout: "pipe", stderr: Bun.file(output) },
    );
    try {
      await until(
        async () =>
          (await read(output)).includes('"server.started"') ||
          child.exitCode !== null,
      );
      expect(child.exitCode).toBeNull();
      child.kill("SIGTERM");
      await until(async () =>
        (await read(output)).includes(
          scenario === "blocked"
            ? '"pi.close","status":"complete"'
            : '"shutdown.failed"',
        ),
      );
      const text = await read(output),
        rows = records(text);
      expect(
        rows.filter((r) => r.phase === "codex.close").map((r) => r.status),
      ).toEqual(scenario === "blocked" ? ["start"] : ["start", "failed"]);
      expect(text).not.toContain("SECRET");
      expect(text).not.toContain("/private/path");
      if (scenario === "failed") expect(await child.exited).toBe(1);
      else expect(child.exitCode).toBeNull();
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
        await child.exited;
      }
      await rm(dir, { recursive: true, force: true });
    }
  }, 15000);
}

test("MCP stdout remains a usable stdio protocol", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } =
    await import("@modelcontextprotocol/sdk/client/stdio.js");
  const dir = await mkdtemp(join(tmpdir(), "grove-observe-mcp-"));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ tools: ["worker_report"] }),
  });
  const client = new Client({ name: "fixture", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL("./mcp.ts", import.meta.url))],
        env: {
          ...envFor(dir),
          FLICKGROVE_ORIGIN: `http://127.0.0.1:${server.port}`,
          FLICKGROVE_AGENT_TOKEN: "test-owned-token",
        },
      }),
    );
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
      "worker_report",
    ]);
  } finally {
    await client.close();
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});
