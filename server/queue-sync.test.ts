import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./workspace";
import { WorkspaceStore } from "./workspace-store";
import { FakeRuntime, fixtureProjects } from "./testing";
import { HostService } from "./hosts";
import { GroveAuth } from "./auth";
import { servePeer } from "./http";
import { authenticator } from "./synthetic-auth";
import { socketWithHeaders } from "./socket-testing";
import { queueEvents } from "./schema";
import { queueSyncPageSchema, type QueueSyncPage } from "../src/queue-contract";

const cookie = (response: Response, name: string) => {
  const value = response.headers
    .getSetCookie()
    .find((s) => s.startsWith(`${name}=`));
  if (!value) throw new Error(`Missing ${name} (${response.status})`);
  return value.split(";")[0]!;
};
async function fixture(
  onSetup?: (value: { directory: string; port: number }) => void,
) {
  const directory = mkdtempSync(join(tmpdir(), "grove-queue-sync-"));
  const cleanups: (() => void)[] = [
    () => rmSync(directory, { recursive: true, force: true }),
  ];
  const cleanup = () => {
    let failure: unknown;
    for (const close of cleanups.splice(0).reverse()) {
      try {
        close();
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  };
  try {
    return await openFixture(directory, cleanups, cleanup, onSetup);
  } catch (error) {
    try {
      cleanup();
    } catch {
      /* Preserve the setup failure. */
    }
    throw error;
  }
}
async function openFixture(
  directory: string,
  cleanups: (() => void)[],
  cleanup: () => void,
  onSetup?: (value: { directory: string; port: number }) => void,
) {
  const runtime = new FakeRuntime();
  let app = new Workspace({
    directory,
    runtime,
    projects: async () => fixtureProjects,
  });
  cleanups.push(() => app.dispose());
  let origin = "";
  let service = new HostService(app, { directory, origin: () => origin });
  const options: Parameters<typeof servePeer>[1] = {
    service,
    origin: () => origin,
    hostname: "127.0.0.1",
    port: 0,
  };
  const server = servePeer(app, options);
  cleanups.push(() => {
    server.stop(true);
  });
  if (server.port === undefined) throw new Error("Test listener has no port");
  const port = server.port;
  origin = `http://localhost:${server.port}`;
  let auth = new GroveAuth(app.store, directory, origin);
  cleanups.push(() => auth.close());
  options.auth = auth;
  if (onSetup) {
    await auth.session(new Headers());
    onSetup({ directory, port });
  }
  const call = (
    path: string,
    session = "",
    method = "GET",
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    fetch(origin.replace("localhost", "127.0.0.1") + path, {
      method,
      headers: {
        host: `localhost:${server.port}`,
        origin,
        cookie: session,
        ...headers,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const register = async (kind: "bootstrap" | "invite", nickname: string) => {
    const issue = auth.issue(kind);
    const paired = await call("/api/auth/pair", "", "POST", {
      code: issue.code,
      nickname,
    });
    const pair = cookie(paired, "grove_pair");
    const opts = await call(
      "/api/auth/passkey/generate-register-options",
      pair,
    );
    const challenge = ((await opts.clone().json()) as { challenge: string })
      .challenge;
    const response = await call(
      "/api/auth/passkey/verify-registration",
      `${pair}; ${cookie(opts, "better-auth.better-auth-passkey")}`,
      "POST",
      {
        createSession: true,
        response: authenticator(origin).register(challenge),
      },
    );
    expect(response.status).toBe(200);
    return cookie(response, "better-auth.session_token");
  };
  const session = await register("bootstrap", "Alice");
  return {
    directory,
    origin,
    port,
    runtime,
    get auth() {
      return auth;
    },
    session,
    register,
    call,
    get app() {
      return app;
    },
    get service() {
      return service;
    },
    restart() {
      auth.close();
      app.dispose();
      app = new Workspace({
        directory,
        runtime,
        projects: async () => fixtureProjects,
      });
      service = new HostService(app, { directory, origin: () => origin });
      options.service = service;
      auth = new GroveAuth(app.store, directory, origin);
      options.auth = auth;
    },
    close: cleanup,
  };
}
const binding = (page: QueueSyncPage) => ({
  "x-grove-queue-instance": page.instanceId,
  "x-grove-queue-user": page.userId,
  "x-grove-queue-generation": page.generation,
});

test("fixture setup failure closes its listener and removes its workspace", async () => {
  let owned!: { directory: string; port: number };
  await expect(
    fixture((value) => {
      owned = value;
      throw new Error("fixture setup failure");
    }),
  ).rejects.toThrow("fixture setup failure");
  expect(existsSync(owned.directory)).toBe(false);
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: owned.port,
    fetch: () => new Response(),
  });
  probe.stop(true);
});

test("ordinary disconnect and natural expiry do not report explicit revocation", async () => {
  const f = await fixture();
  try {
    const open = () =>
      socketWithHeaders(`ws://127.0.0.1:${f.port}/api/socket`, {
        Host: `localhost:${f.port}`,
        Origin: f.origin,
        Cookie: f.session,
      });
    const ordinary = open();
    const normalClose = new Promise<{ code: number; reason: string }>(
      (resolve) =>
        ordinary.addEventListener(
          "close",
          (e) => resolve({ code: e.code, reason: e.reason }),
          { once: true },
        ),
    );
    await new Promise<void>((resolve, reject) => {
      ordinary.addEventListener("open", () => resolve(), { once: true });
      ordinary.addEventListener(
        "error",
        () => reject(new Error("socket failed")),
        { once: true },
      );
    });
    ordinary.close(1000, "fixture_disconnect");
    expect((await normalClose).code).toBe(1000);
    const original = f.auth.session.bind(f.auth);
    const expiresAt = Date.now() + 600;
    spyOn(f.auth, "session").mockImplementation(async (headers) => {
      const human = await original(headers);
      return human && { ...human, expiresAt };
    });
    const expiring = open();
    const expired = new Promise<{ code: number; reason: string }>((resolve) =>
      expiring.addEventListener(
        "close",
        (e) => resolve({ code: e.code, reason: e.reason }),
        { once: true },
      ),
    );
    await new Promise<void>((resolve, reject) => {
      expiring.addEventListener("open", () => resolve(), { once: true });
      expiring.addEventListener(
        "error",
        () => reject(new Error("socket failed")),
        { once: true },
      );
    });
    const expiredClose = await expired;
    expect(expiredClose.code).toBe(1006);
    expect(expiredClose.reason).not.toBe("session_revoked");
  } finally {
    f.close();
  }
});

test("two signed-in users share events while replica bindings stay user-specific", async () => {
  const f = await fixture();
  try {
    await f.app.createOrc("alpha");
    const alice = (await (
      await f.call("/api/queue-sync", f.session)
    ).json()) as QueueSyncPage;
    const bobSession = await f.register("invite", "Bob");
    const wrong = await f.call(
      `/api/queue-sync?after=${alice.head}`,
      bobSession,
      "GET",
      undefined,
      binding(alice),
    );
    expect(wrong.status).toBe(409);
    expect(await wrong.json()).toEqual({ error: "identity_mismatch" });
    const bob = (await (
      await f.call("/api/queue-sync", bobSession)
    ).json()) as QueueSyncPage;
    expect(bob.userId).not.toBe(alice.userId);
    expect(bob.instanceId).toBe(alice.instanceId);
    expect(bob.generation).toBe(alice.generation);
    expect(bob.events).toEqual(alice.events);
    expect(
      (await f.call("/api/auth/sign-out", f.session, "POST", {})).status,
    ).toBe(200);
    expect(
      (
        await f.call(
          `/api/queue-sync?after=${bob.head}`,
          bobSession,
          "GET",
          undefined,
          binding(bob),
        )
      ).status,
    ).toBe(200);
  } finally {
    f.close();
  }
});

test("authenticated queue pages wake, retain original cursors and revoke active reads", async () => {
  const f = await fixture();
  try {
    expect((await f.call("/api/queue-sync")).status).toBe(401);
    expect((await f.call("/api/queue-sync", f.session, "POST")).status).toBe(
      405,
    );
    expect(
      (
        await f.call("/api/queue-sync", f.session, "GET", undefined, {
          origin: "https://wrong.invalid",
        })
      ).status,
    ).toBe(403);
    const first = (await (
      await f.call("/api/queue-sync", f.session)
    ).json()) as QueueSyncPage;
    expect(first).toMatchObject({
      instanceId: f.service.identity.id,
      head: 0,
      events: [],
      hasMore: false,
    });
    expect(first.expiresAt).toBeGreaterThan(Date.now());
    expect(
      (
        await f.call(
          "/api/queue-sync?after=1",
          f.session,
          "GET",
          undefined,
          binding(first),
        )
      ).status,
    ).toBe(409);
    expect((await f.call("/api/queue-sync?after=-1", f.session)).status).toBe(
      400,
    );
    expect(
      (
        await f.call("/api/queue-sync?after=0", f.session, "GET", undefined, {
          ...binding(first),
          "x-grove-queue-user": "other",
        })
      ).status,
    ).toBe(409);
    const pending = f.call(
      "/api/queue-sync?after=0&wait=1",
      f.session,
      "GET",
      undefined,
      binding(first),
    );
    await Bun.sleep(30);
    const a = await f.app.createOrc("alpha");
    const page = (await (await pending).json()) as QueueSyncPage;
    expect(page.events.at(-1)).toMatchObject({
      sessionId: `${first.instanceId}:${a.id}`,
      change: { paused: false, upsert: [], remove: [] },
    });
    const head = page.head;
    await f.app.send(a.id, "in progress", "initial");
    await f.app.enqueueFollowUp(a.id, "queued", "queue");
    const second = (await (
      await f.call(
        `/api/queue-sync?after=${head}`,
        f.session,
        "GET",
        undefined,
        binding(first),
      )
    ).json()) as QueueSyncPage;
    expect(queueSyncPageSchema.parse(second)).toEqual(second);
    expect(
      second.events
        .flatMap((e) => e.change.upsert)
        .some((v) => v.item.id === "queue" && v.item.status === "waiting"),
    ).toBe(true);
    expect(second.events.every((e) => e.sequence > head)).toBe(true);
    const priorInputs = f.runtime.inputs.length;
    const saved = second.head;
    f.restart();
    const recovered = (await (
      await f.call(
        `/api/queue-sync?after=${saved}`,
        f.session,
        "GET",
        undefined,
        binding(first),
      )
    ).json()) as QueueSyncPage;
    expect(recovered.generation).toBe(first.generation);
    const missed = (await (
      await f.call(
        `/api/queue-sync?after=${head}`,
        f.session,
        "GET",
        undefined,
        binding(first),
      )
    ).json()) as QueueSyncPage;
    expect(
      missed.events.some(
        (event) =>
          event.sequence <= saved &&
          event.change.upsert.some((row) => row.item.id === "queue"),
      ),
    ).toBe(true);
    await Bun.sleep(50);
    expect(f.runtime.inputs).toHaveLength(priorInputs);
    const revoked = f.call(
      `/api/queue-sync?after=${recovered.head}&wait=1`,
      f.session,
      "GET",
      undefined,
      binding(first),
    );
    await Bun.sleep(30);
    expect(
      (await f.call("/api/auth/sign-out", f.session, "POST", {})).status,
    ).toBe(200);
    const response = await revoked;
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "session_revoked" });
  } finally {
    f.close();
  }
});

test("expiry of an active long poll is distinguishable from revocation", async () => {
  const f = await fixture();
  try {
    const human = await f.auth.session(new Headers({ cookie: f.session }));
    expect(human).not.toBeNull();
    const expiresAt = Date.now() + 1000;
    const original = f.auth.session.bind(f.auth);
    spyOn(f.auth, "session").mockImplementation(async (headers) => {
      const session = await original(headers);
      return session && { ...session, expiresAt };
    });
    const initial = (await (
      await f.call("/api/queue-sync", f.session)
    ).json()) as QueueSyncPage;
    const result = await f.call(
      "/api/queue-sync?wait=1",
      f.session,
      "GET",
      undefined,
      binding(initial),
    );
    expect(result.status).toBe(401);
    expect(await result.json()).toEqual({ error: "session_expired" });
  } finally {
    f.close();
  }
});

test("queue event and business admission roll back together", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grove-queue-rollback-"));
  const runtime = new FakeRuntime();
  const app = new Workspace({
    directory,
    runtime,
    projects: async () => fixtureProjects,
  });
  try {
    const a = await app.createOrc("alpha");
    await app.send(a.id, "working", "first");
    const before = app.store.queueProgress().head;
    app.store.sqlite.exec(
      "CREATE TRIGGER fail_queue_event BEFORE INSERT ON queue_events BEGIN SELECT RAISE(ABORT, 'fixture failure'); END",
    );
    await expect(
      app.enqueueFollowUp(a.id, "queued", "rolled-back"),
    ).rejects.toThrow();
    expect(app.store.queueProgress().head).toBe(before);
    expect(
      app.store.sqlite
        .query(
          "SELECT operation_id FROM deliveries WHERE operation_id='rolled-back'",
        )
        .get(),
    ).toBeNull();
    expect(
      runtime.inputs.some((input) => input.clientId === "rolled-back"),
    ).toBe(false);
  } finally {
    app.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("queue pages preserve ordered cursor boundaries", async () => {
  const f = await fixture();
  try {
    f.app.store.db
      .insert(queueEvents)
      .values(
        Array.from({ length: 105 }, (_, index) => ({
          sessionId: "fixture",
          change: {
            paused: false,
            canContinue: false,
            upsert: [],
            remove: [`operation-${index}`],
          },
        })),
      )
      .run();
    const first = (await (
      await f.call("/api/queue-sync", f.session)
    ).json()) as QueueSyncPage;
    expect(first.events).toHaveLength(100);
    expect(first.hasMore).toBe(true);
    const second = (await (
      await f.call(
        `/api/queue-sync?after=${first.events.at(-1)!.sequence}`,
        f.session,
        "GET",
        undefined,
        binding(first),
      )
    ).json()) as QueueSyncPage;
    expect(second.events).toHaveLength(5);
    expect(second.hasMore).toBe(false);
    const repeated = (await (
      await f.call(
        `/api/queue-sync?after=${first.events.at(-1)!.sequence}`,
        f.session,
        "GET",
        undefined,
        binding(first),
      )
    ).json()) as QueueSyncPage;
    expect(repeated.events).toEqual(second.events);
    expect(
      [...first.events, ...second.events].map((event) => event.sequence),
    ).toEqual(Array.from({ length: 105 }, (_, index) => index + 1));
  } finally {
    f.close();
  }
});

test("legacy persisted queue initializes without replaying unknown or completed work", () => {
  const directory = mkdtempSync(join(tmpdir(), "grove-queue-legacy-"));
  const path = join(directory, "workspace.sqlite");
  const store = new WorkspaceStore(path);
  store.track(
    {
      id: "old",
      token: "private",
      role: "orc",
      title: "old",
      project: fixtureProjects[0],
      model: "sol",
      effort: "high",
      serviceTier: "default",
      state: "idle",
      closed: false,
      threadId: "thread-old",
      turnEnded: true,
      messages: [],
      questions: [],
      deliveries: [
        {
          id: "completed",
          text: "done",
          source: "user",
          mode: "follow_up",
          status: "sent",
          turnId: "turn-old",
          questionIds: [],
          at: 1,
          followUpEvidence: { turnId: "turn-old", terminalObserved: true },
        },
        {
          id: "report",
          text: "unknown report",
          source: "worker",
          status: "uncertain",
          questionIds: [],
          at: 2,
        },
        {
          id: "waiting",
          text: "next",
          source: "user",
          mode: "follow_up",
          status: "waiting",
          questionIds: [],
          at: 3,
        },
      ],
    },
    true,
  );
  store.flush();
  store.close();
  const runtime = new FakeRuntime();
  const app = new Workspace({
    directory,
    runtime,
    projects: async () => fixtureProjects,
  });
  try {
    const events = app.store.queueEventsAfter(0, 100);
    expect(events).toHaveLength(1);
    expect(events[0].change.paused).toBe(true);
    expect(events[0].change.upsert.map((row) => row.item.id)).toEqual([
      "waiting",
    ]);
    expect(events[0].change.upsert[0].position).toBe(2);
    expect(runtime.inputs).toHaveLength(0);
    expect(app.lookupFollowUp("old", "completed")?.status).toBe("sent");
  } finally {
    app.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("close and explicit reopen keep queue state aligned without sending input", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grove-queue-reopen-"));
  const runtime = new FakeRuntime();
  const app = new Workspace({
    directory,
    runtime,
    projects: async () => fixtureProjects,
  });
  try {
    const a = await app.createOrc("alpha");
    await app.send(a.id, "first", "first");
    const turnId = app.detail(a.id).turnId!;
    await app.enqueueFollowUp(a.id, "queued", "queued");
    await app.stop(a.id, turnId);
    runtime.emit(a.id, { type: "completed", turnId, status: "interrupted" });
    await app.cancelFollowUp(a.id, "queued");
    await app.closeTree(a.id);
    const closed = app.store
      .queueEventsAfter(0, 100)
      .filter((event) => event.sessionId === a.id)
      .at(-1)!;
    expect(closed.change).toMatchObject({ paused: false, canContinue: false });
    await app.resumeHistory("alpha", app.store.byId(a.id)!.threadId!, false);
    const reopened = app.store
      .queueEventsAfter(closed.sequence, 100)
      .filter((event) => event.sessionId === a.id);
    expect(reopened.at(-1)?.change).toMatchObject({
      paused: !!app.detail(a.id).followUpPaused,
      canContinue: true,
      upsert: [],
      remove: [],
    });
    expect(runtime.inputs.map((input) => input.clientId)).toEqual(["first"]);
  } finally {
    app.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Continue availability follows the pending Stop boundary", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grove-queue-stop-"));
  const runtime = new FakeRuntime();
  const app = new Workspace({
    directory,
    runtime,
    projects: async () => fixtureProjects,
  });
  try {
    const a = await app.createOrc("alpha");
    await app.send(a.id, "first", "first");
    const turnId = app.detail(a.id).turnId!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtime.interruptOverride = () => gate;
    const stopping = app.stop(a.id, turnId);
    runtime.emit(a.id, { type: "completed", turnId, status: "interrupted" });
    expect(app.detail(a.id).canContinueFollowUps).toBe(false);
    const before = app.store.queueProgress().head;
    release();
    await stopping;
    expect(app.detail(a.id).canContinueFollowUps).toBe(true);
    expect(
      app.store.queueEventsAfter(before, 100).at(-1)?.change.canContinue,
    ).toBe(true);
    expect(runtime.inputs.map((input) => input.clientId)).toEqual(["first"]);
  } finally {
    app.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});
