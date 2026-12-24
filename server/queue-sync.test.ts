import { openGrove } from "../src/chord-client";
import { sessionView, timelineView, untilTimeline } from "./timeline-testing";
import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./workspace";
import { WorkspaceStore } from "./workspace-store";
import {
  FakeRuntime,
  fixtureProjects,
  memberPresetsFixtureSync,
} from "./testing";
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
    memberPresets: memberPresetsFixtureSync(directory),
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
    pull: async (previous?: QueueSyncPage) =>
      queueSyncPageSchema.parse(
        await (
          await call(
            `/api/queue-sync?after=${previous?.head ?? 0}`,
            session,
            "GET",
            undefined,
            previous && binding(previous),
          )
        ).json(),
      ),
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
    expect(bob.events.slice(0, alice.events.length)).toEqual(alice.events);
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
    expect(
      page.events.filter((e) => "paused" in e.change).at(-1),
    ).toMatchObject({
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
        .flatMap((e) => ("upsert" in e.change ? e.change.upsert : []))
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
          "upsert" in event.change &&
          event.change.upsert.some((row) => row.item.id === "queue"),
      ),
    ).toBe(true);
    await Bun.sleep(50);
    expect(f.runtime.inputs).toHaveLength(priorInputs);
    await untilTimeline(() => timelineView(f.app, a.id).status === "ready");
    const revoked = f.call(
      `/api/queue-sync?after=${f.app.store.queueProgress().head}&wait=1`,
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

for (const field of ["upsert", "session"])
  test(`${field} event failure rolls back the shared cursor and business admission`, async () => {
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
        `CREATE TRIGGER fail_queue_event BEFORE INSERT ON queue_events WHEN json_type(new.change, '$.${field}') IS NOT NULL BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`,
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
      roleDivisionSnapshot: "private division",
      orcPromptSnapshot: "private prompt",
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
    expect(events).toHaveLength(2);
    expect(events[1].change).toMatchObject({
      session: { id: "old", position: 0, state: "idle", recoveryCount: 0 },
    });
    expect(JSON.stringify(events[1])).not.toMatch(
      /lastActivityAt|unknown report|private/,
    );
    if (!("upsert" in events[0].change)) throw Error("Expected queue change");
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

test("authenticated session replay follows renames, retires closed summaries and resumes in list order", async () => {
  const f = await fixture();
  try {
    const first = await f.app.createOrc("alpha");
    const second = await f.app.createOrc("beta");
    const { pull } = f;
    const sessions = (page: QueueSyncPage) =>
      page.events.flatMap((e) =>
        "session" in e.change
          ? [{ id: e.sessionId, session: e.change.session }]
          : [],
      );
    const before = await pull();
    const id = before.instanceId + ":" + first.id;
    const other = before.instanceId + ":" + second.id;
    expect([
      ...new Map(
        sessions(before).map((row) => [row.session?.id, row.session?.position]),
      ),
    ]).toEqual([
      [id, 0],
      [other, 1],
    ]);
    await f.app.rename(first.id, "retired title");
    const renamed = await pull(before);
    expect(sessions(renamed)).toMatchObject([
      {
        id,
        session: {
          id,
          hostId: before.instanceId,
          closed: false,
          title: "retired title",
          position: 0,
        },
      },
    ]);
    await f.app.closeTree(first.id);
    const closed = await pull(renamed);
    expect(sessions(closed)).toEqual([{ id, session: null }]);
    const cold = await pull();
    expect(
      sessions(cold)
        .filter((row) => row.id === id)
        .every((row) => row.session === null),
    ).toBe(true);
    expect(JSON.stringify(cold)).not.toContain("retired title");
    f.restart();
    const resumed = await pull(closed);
    expect(sessions(resumed)).toEqual([]);
    await f.app.resumeHistory("alpha", first.threadId!, false);
    const reopened = await pull(resumed);
    expect(sessions(reopened)).toMatchObject([
      { id, session: { id, position: 2, closed: false } },
    ]);
    expect(f.runtime.inputs).toHaveLength(0);
  } finally {
    f.close();
  }
});

test("restart clears externally closed and removed projections and releases the previous long poll", async () => {
  const f = await fixture();
  try {
    const closed = await f.app.createOrc("alpha");
    const removed = await f.app.createOrc("beta");
    for (const a of [closed, removed]) {
      await f.app.rename(a.id, "retired title");
      f.runtime.historyItems.set(a.threadId!, [
        { id: "retired", role: "assistant", text: "retired body", at: 1 },
      ]);
    }
    const { pull } = f;
    await pull();
    await untilTimeline(() =>
      [closed, removed].every(
        (a) => timelineView(f.app, a.id).status === "ready",
      ),
    );
    const before = await pull();
    expect(JSON.stringify(before)).toContain("retired body");
    const subscribed = Promise.withResolvers<void>();
    const subscribe = f.app.subscribe.bind(f.app);
    spyOn(f.app, "subscribe").mockImplementation((listener) => {
      subscribed.resolve();
      return subscribe(listener);
    });
    const pending = f.call(
      `/api/queue-sync?after=${before.head}&wait=1`,
      f.session,
      "GET",
      undefined,
      binding(before),
    );
    await subscribed.promise;
    f.app.store.sqlite
      .query("UPDATE sessions SET closed=1 WHERE id=?")
      .run(closed.id);
    f.app.store.sqlite.query("DELETE FROM sessions WHERE id=?").run(removed.id);
    f.restart();
    expect((await pending).status).toBe(503);
    const delta = await pull(before);
    for (const a of [closed, removed]) {
      expect(
        delta.events
          .filter((e) => e.sessionId === before.instanceId + ":" + a.id)
          .map((e) => e.change),
      ).toEqual([{ timeline: null }, { session: null }]);
    }
    const cold = await pull();
    expect(JSON.stringify(cold)).not.toContain("retired");
    expect(cold.events.map((e) => e.sequence)).toEqual(
      Array.from({ length: cold.head }, (_, i) => i + 1),
    );
    f.restart();
    expect((await pull(cold)).events).toEqual([]);
    expect(f.runtime.inputs).toHaveLength(0);
  } finally {
    f.close();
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
    expect(sessionView(app, a.id)?.state).toBe("stopping");
    runtime.emit(a.id, { type: "completed", turnId, status: "interrupted" });
    await app.cancelFollowUp(a.id, "queued");
    await app.closeTree(a.id);
    const closed = app.store
      .queueEventsAfter(0, 100)
      .filter((event) => event.sessionId === a.id && "upsert" in event.change)
      .at(-1)!;
    expect(closed.change).toMatchObject({ paused: false, canContinue: false });
    await app.resumeHistory("alpha", app.store.byId(a.id)!.threadId!, false);
    const reopened = app.store
      .queueEventsAfter(closed.sequence, 100)
      .filter((event) => event.sessionId === a.id && "upsert" in event.change);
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
      app.store
        .queueEventsAfter(before, 100)
        .filter((e) => "canContinue" in e.change)
        .at(-1)?.change,
    ).toMatchObject({ canContinue: true });
    expect(runtime.inputs.map((input) => input.clientId)).toEqual(["first"]);
  } finally {
    app.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("authenticated timeline backfills the selection first, deduplicates overlapping pages and preserves arrivals", async () => {
  const f = await fixture();
  const gate = Promise.withResolvers<void>();
  try {
    const other = await f.app.createOrc("beta");
    const a = await f.app.createOrc("alpha");
    const id = a.id;
    await f.app.send(id, "same", "one", undefined, f.auth.users()[0].id);
    const turnId = f.app.detail(id).turnId!;
    const items = f.runtime.historyItems.get(a.threadId!)!;
    const older = Array.from({ length: 60 }, (_, i) => ({
      role: "assistant" as const,
      id: "old" + i,
      text: "same",
      at: 1,
    }));
    items.unshift(...older);
    const calls: string[] = [];
    const cursors: string[] = [];
    const read = f.runtime.historyMessages.bind(f.runtime);
    f.runtime.historyMessages = async (t, c) => {
      calls.push(t);
      if (c) cursors.push(c);
      const page = await read(t, c);
      if (t === a.threadId && !c) await gate.promise;
      if (c && Number(c) > 0) page.messages.push(items[Number(c)]);
      return page;
    };
    const qualified = f.service.identity.id + ":" + id;
    f.service.prioritizeTimeline(qualified);
    expect((await f.call("/api/queue-sync")).status).toBe(401);
    expect(calls).toEqual([]);
    const pull = async () =>
      queueSyncPageSchema.parse(
        await (await f.call("/api/queue-sync", f.session)).json(),
      );
    await Promise.all([pull(), pull()]);
    await untilTimeline(() => calls.length > 0);
    expect(calls).toEqual([a.threadId!]);
    for (const [id2, phase] of [
      ["p", "commentary"],
      ["r", "final_answer"],
    ]) {
      f.runtime.emit(id, {
        type: "item",
        turnId,
        item: { type: "agentMessage", id: id2, text: "same", phase },
      });
    }
    f.runtime.emit(id, {
      type: "item",
      turnId,
      item: {
        type: "agentMessage",
        id: "q",
        text: "pick",
        delivery: "async",
        questions: [{ question: "which?" }],
      },
    });
    await f.app.answerBatch(
      id,
      [{ questionId: "q:0", answer: "blue" }],
      "answer",
      f.auth.users()[0].id,
    );
    expect(timelineView(f.app, id).messages.map((m) => m.id)).toEqual([
      "native-one",
      "p",
      "r",
      "q",
      "native-answer",
    ]);
    gate.resolve();
    await untilTimeline(() => timelineView(f.app, other.id).status === "ready");
    const view = timelineView(f.app, id);
    expect(view.messages.map((m) => m.id)).toEqual(items.map((m) => m.id));
    expect(new Set(view.positions).size).toBe(items.length);
    expect(view.questions).toMatchObject([
      { text: "which?", answer: "blue", state: "answered" },
    ]);
    expect(view.messages.slice(-4)).toMatchObject([
      { kind: "progress" },
      { kind: "result" },
      { questionItemId: "q" },
      {
        author: { name: "Alice" },
        delivery: { source: "question", questionIds: ["q:0"] },
      },
    ]);
    expect(cursors).toEqual(["31", "1"]);
    const page = await pull();
    const summaries = page.events.flatMap((e) =>
      e.sessionId === qualified && "session" in e.change && e.change.session
        ? [e.change.session]
        : [],
    );
    expect(
      summaries.some(
        (a) =>
          a.unansweredCount === 1 &&
          a.questions[0]?.notificationText === "which?",
      ),
    ).toBe(true);
    expect(summaries.at(-1)).toMatchObject({
      unansweredCount: 0,
      questions: [
        { state: "answered", text: "", options: [], recoveryRef: true },
      ],
      participants: [
        {
          user: { name: "Alice" },
          lastSpokeAt: f.app.store.participants(id)[0].lastSpokeAt,
        },
      ],
    });
    expect(JSON.stringify(summaries)).not.toContain("blue");
    const profile = await f.call("/api/auth/profile", f.session, "POST", {
      name: "Alicia",
      color: f.auth.users()[0].color,
    });
    expect(profile.status).toBe(200);
    expect(
      (await pull()).events.filter(
        (e) => e.sequence > page.head && "session" in e.change,
      ),
    ).toMatchObject([
      {
        sessionId: qualified,
        change: { session: { participants: [{ user: { name: "Alicia" } }] } },
      },
    ]);
    expect(
      page.events
        .filter(
          (e) =>
            "timeline" in e.change &&
            e.change.timeline?.threadId === a.threadId,
        )
        .every((e) => e.sessionId === qualified),
    ).toBe(true);
    expect(JSON.stringify(page)).not.toContain(f.runtime.agents.get(id)!.token);
    expect(f.runtime.inputs.map((i) => i.clientId)).toEqual(["one", "answer"]);
  } finally {
    gate.resolve();
    f.close();
  }
});

test("recovery after projection failure reads native pages without resubmission and retires every body on close", async () => {
  const f = await fixture();
  const gate = Promise.withResolvers<void>();
  try {
    const a = await f.app.createOrc("alpha");
    const items = Array.from({ length: 65 }, (_, i) => ({
      id: "m" + i,
      role: "assistant" as const,
      text: "private-" + i,
      at: 0,
    }));
    f.runtime.historyItems.set(a.threadId!, items);
    const read = f.runtime.historyMessages.bind(f.runtime);
    const open = spyOn(f.runtime, "open");
    let fail = true;
    f.runtime.historyMessages = async (t, c) => {
      if (c && fail) {
        fail = false;
        f.app.store.sqlite.run(
          "CREATE TRIGGER interrupt BEFORE INSERT ON queue_events BEGIN SELECT RAISE(ABORT,'fixture'); END",
        );
      }
      return read(t, c);
    };
    const pull = async () =>
      queueSyncPageSchema.parse(
        await (await f.call("/api/queue-sync", f.session)).json(),
      );
    await pull();
    await untilTimeline(() => !fail);
    expect(timelineView(f.app, a.id).messages).toHaveLength(30);
    f.app.store.sqlite.run("DROP TRIGGER interrupt");
    const head = f.app.store.queueProgress().head;
    f.restart();
    await pull();
    await untilTimeline(() => timelineView(f.app, a.id).status === "ready");
    expect(timelineView(f.app, a.id).messages.map((m) => m.id)).toEqual(
      items.map((m) => m.id),
    );
    const recovered = f.app.store
      .queueEventsAfter(head, 100)
      .flatMap((e) =>
        "timeline" in e.change ? (e.change.timeline?.upsert ?? []) : [],
      );
    expect(recovered).toHaveLength(35);
    const before = await pull();
    let pending = false;
    f.runtime.historyMessages = async (t, c) => {
      pending = true;
      await gate.promise;
      return read(t, c);
    };
    f.service.prioritizeTimeline(before.instanceId + ":" + a.id);
    await untilTimeline(() => pending);
    expect(open).not.toHaveBeenCalled();
    await f.app.closeTree(a.id);
    gate.resolve();
    await Bun.sleep(15);
    const after = await pull();
    expect(after.events.map((e) => e.sequence)).toEqual(
      Array.from({ length: after.head }, (_, i) => i + 1),
    );
    expect(
      after.events.some(
        (e) =>
          e.sequence > before.head &&
          "timeline" in e.change &&
          e.change.timeline === null,
      ),
    ).toBe(true);
    expect(after.events.some((e) => "paused" in e.change)).toBe(true);
    expect(JSON.stringify(after)).not.toContain("private-");
    expect(timelineView(f.app, a.id).messages).toHaveLength(0);
    expect(f.runtime.inputs).toHaveLength(0);
    expect(
      (await f.app.historyMessages("alpha", a.threadId!)).messages.at(-1)?.text,
    ).toBe("private-64");
  } finally {
    gate.resolve();
    f.close();
  }
});

test("an Orc hides member reports while the member timeline retains its own visible input", async () => {
  const f = await fixture();
  try {
    const a = await f.app.createOrc("alpha");
    const owner = f.runtime.agents.get(a.id)!.token;
    const worker = (await f.app.tool(owner, "worker_start", {
      project: "alpha",
      title: "member",
      spec: "fixture",
      message: "member input",
    })) as { id: string };
    const token = f.runtime.agents.get(worker.id)!.token;
    await f.app.tool(token, "worker_report", { message: "hidden report" });
    await f.call("/api/queue-sync", f.session);
    await untilTimeline(() =>
      [a, worker].every((v) => timelineView(f.app, v.id).status === "ready"),
    );
    const page = queueSyncPageSchema.parse(
      await (await f.call("/api/queue-sync", f.session)).json(),
    );
    const memberId = page.instanceId + ":" + worker.id;
    expect(
      page.events
        .filter((e) => e.sessionId === memberId && "session" in e.change)
        .at(-1)?.change,
    ).toMatchObject({
      session: {
        id: memberId,
        hostId: page.instanceId,
        ownerId: page.instanceId + ":" + a.id,
        role: "worker",
        state: "working",
      },
    });
    f.runtime.emit(worker.id, {
      type: "completed",
      turnId: f.app.detail(worker.id).turnId!,
      status: "completed",
    });
    expect(sessionView(f.app, worker.id)?.state).toBe("idle");
    expect(JSON.stringify(page)).not.toContain("hidden report");
    expect(JSON.stringify(page)).not.toContain(token);
    expect(
      timelineView(f.app, worker.id).messages.some((m) =>
        m.text.includes("member input"),
      ),
    ).toBe(true);
  } finally {
    f.close();
  }
});

test("provisional replacements use only operation identity and only positive native evidence confirms an unknown command", async () => {
  const f = await fixture();
  try {
    const open = f.runtime.open.bind(f.runtime);
    f.runtime.open = (agent, notify) =>
      open(agent, (e) => {
        if (e.type !== "item" || e.item.type !== "userMessage") notify(e);
      });
    const a = await f.app.createOrc("alpha");
    const view = () => timelineView(f.app, a.id);
    const pull = async () =>
      queueSyncPageSchema.parse(
        await (await f.call("/api/queue-sync", f.session)).json(),
      );
    await pull();
    await untilTimeline(() => view().status === "ready");
    await f.app.send(a.id, "equal", "aa");
    await f.app.send(a.id, "equal", "bb");
    const provisional = view();
    expect(provisional.messages.map((m) => m.provisional)).toEqual([
      true,
      true,
    ]);
    f.runtime.sendOverride = async () => {
      throw Error("unknown");
    };
    await f.app.send(a.id, "equal", "unknown");
    expect(f.app.lookup(a.id, "unknown")).toBeNull();
    const items = f.runtime.historyItems.get(a.threadId!)!;
    items.push({
      id: "native-unknown",
      clientId: "unknown",
      role: "user",
      text: "equal",
      at: 1,
    });
    const qualified = f.service.identity.id + ":" + a.id;
    const read = f.runtime.historyMessages.bind(f.runtime);
    f.runtime.historyMessages = async () => {
      throw Error("unavailable");
    };
    f.service.prioritizeTimeline(qualified);
    await untilTimeline(() => view().status === "error");
    expect(view().messages).toEqual(provisional.messages);
    f.runtime.historyMessages = read;
    f.service.prioritizeTimeline(qualified);
    await untilTimeline(() => view().status === "ready");
    expect(view().messages.map((m) => m.id)).toEqual(items.map((m) => m.id));
    expect(view().positions.slice(0, 2)).toEqual(provisional.positions);
    expect(f.app.lookup(a.id, "unknown")?.state).toBe("accepted");
    expect(f.runtime.inputs.map((i) => i.clientId)).toEqual([
      "aa",
      "bb",
      "unknown",
    ]);
  } finally {
    f.close();
  }
});

test("a user notification after completion corrects the published order from the native page", async () => {
  const f = await fixture();
  try {
    const a = await f.app.createOrc("alpha");
    await f.app.send(a.id, "start", "initial");
    const turnId = f.app.detail(a.id).turnId!;
    f.runtime.emit(a.id, {
      type: "item",
      turnId,
      item: { id: "reply", type: "agentMessage", text: "equal" },
    });
    f.runtime.emit(a.id, { type: "completed", turnId, status: "completed" });
    await f.call("/api/queue-sync", f.session);
    const view = () => timelineView(f.app, a.id);
    await untilTimeline(() => view().status === "ready");
    const user = {
      id: "late",
      role: "user" as const,
      text: "equal",
      turnId,
      at: 1,
    };
    f.runtime.historyItems.get(a.threadId!)!.splice(1, 0, user);
    f.runtime.emit(a.id, {
      type: "item",
      turnId,
      item: { id: user.id, type: "userMessage", text: user.text },
    });
    await untilTimeline(() => f.app.detail(a.id).messages[1]?.id === user.id);
    expect(view().messages.map((m) => m.id)).toEqual([
      "native-initial",
      "late",
      "reply",
    ]);
  } finally {
    f.close();
  }
});

test("accepted provisional input is sought past the latest anchor only while selected, including after reselection", async () => {
  const f = await fixture();
  let client: Awaited<ReturnType<typeof openGrove>> | undefined;
  try {
    client = await openGrove(
      socketWithHeaders(`ws://127.0.0.1:${f.port}/api/socket`, {
        Host: `localhost:${f.port}`,
        Origin: f.origin,
        Cookie: f.session,
      }),
      () => {},
      () => {},
    );
    const open = f.runtime.open.bind(f.runtime);
    f.runtime.open = (agent, notify) =>
      open(agent, (e) => {
        if (e.type !== "item" || e.item.type !== "userMessage") notify(e);
      });
    const a = await f.app.createOrc("alpha");
    const id = f.service.identity.id + ":" + a.id;
    const view = () => timelineView(f.app, a.id);
    await f.app.send(a.id, "late", "original");
    const items = f.runtime.historyItems.get(a.threadId!)!;
    const deferred = items.shift()!;
    for (let i = 0; i < 65; i++)
      items.push({ id: "later" + i, role: "assistant", text: "late", at: 1 });
    const reads = spyOn(f.runtime, "historyMessages");
    await f.call("/api/queue-sync", f.session);
    await untilTimeline(() => view().status === "ready");
    expect(
      view().messages.filter((m) => m.clientId === "original"),
    ).toMatchObject([{ provisional: true }]);
    expect(f.app.lookup(a.id, "original")?.state).toBe("accepted");
    await client.call("select", { ids: [id] });
    await untilTimeline(() => reads.mock.calls.length >= 6);
    await client.call("select", { ids: [] });
    const left = reads.mock.calls.length;
    await Bun.sleep(650);
    expect(reads.mock.calls.length).toBe(left);
    await client.call("select", { ids: [id] });
    await untilTimeline(() => reads.mock.calls.length >= left + 3);
    // No callback, publication hint, or new completed event after this point.
    items.unshift(deferred);
    await untilTimeline(() =>
      view().messages.some((m) => m.id === deferred.id),
    );
    const ready = view();
    expect(ready.messages.map((m) => m.id)).toEqual(items.map((m) => m.id));
    expect(
      ready.messages.filter((m) => m.clientId === "original"),
    ).toHaveLength(1);
    const caughtUp = reads.mock.calls.length;
    await Bun.sleep(1100);
    expect(reads.mock.calls.length).toBe(caughtUp);
    expect(f.runtime.inputs.map((i) => i.clientId)).toEqual(["original"]);
  } finally {
    client?.close();
    f.close();
  }
});

test("a receipt without a retained provisional row repairs order across earlier page boundaries after restart", async () => {
  const f = await fixture();
  try {
    const a = await f.app.createOrc("alpha");
    await f.app.send(a.id, "late", "original");
    const items = f.runtime.historyItems.get(a.threadId!)!;
    const deferred = items.shift()!;
    f.runtime.emit(a.id, {
      type: "completed",
      turnId: f.app.detail(a.id).turnId!,
      status: "completed",
    });
    for (let i = 0; i < 125; i++)
      items.push({ id: "m" + i, role: "assistant", text: "late", at: 1 });
    f.restart();
    const view = () => timelineView(f.app, a.id);
    const release = f.service.prioritizeTimeline(
      f.service.identity.id + ":" + a.id,
    );
    await f.call("/api/queue-sync", f.session);
    await untilTimeline(() => view().status === "ready");
    expect(view().messages).toHaveLength(125);
    items.splice(90, 0, deferred);
    await untilTimeline(() => view().messages.length === 126);
    await untilTimeline(() => new Set(view().positions).size === 126);
    release();
    const final = view();
    expect(new Set(final.positions).size).toBe(126);
    expect(final.messages.map((m) => m.id)).toEqual(items.map((m) => m.id));
    expect(f.runtime.inputs).toHaveLength(1);
  } finally {
    f.close();
  }
});

test("select repairs missing questions during a history read without republishing unchanged records", async () => {
  const f = await fixture(),
    gate = Promise.withResolvers<void>();
  try {
    let owner!: import("./runtime").RuntimeAgent;
    const open = f.runtime.open.bind(f.runtime);
    f.runtime.open = (a, notify) => {
      owner = a;
      return open(a, notify);
    };
    const a = await f.app.createOrc("alpha");
    const id = f.service.identity.id + ":" + a.id;
    const view = () => timelineView(f.app, a.id);
    await f.call("/api/queue-sync", f.session);
    await untilTimeline(() => view().status === "ready");
    const reading = Promise.withResolvers<void>();
    f.runtime.historyMessages = async () => {
      reading.resolve();
      await gate.promise;
      return { messages: [], nextCursor: null };
    };
    const leave = f.service.prioritizeTimeline(id);
    await reading.promise;
    // Model a committed business change whose publication was missed.
    owner.questions.push({
      id: "item:0",
      itemId: "item",
      title: "Choice",
      text: "Which?",
      options: [{ label: "A" }],
      index: 0,
      state: "unanswered",
      at: 1,
    });
    f.app.store.flush();
    expect(view().questions).toEqual([]);
    leave();
    const retry = f.service.prioritizeTimeline(id);
    await untilTimeline(() => view().questions.length === 1);
    expect(view().questions).toEqual(f.app.questionHistory(a.id));
    retry();
    const head = f.app.store.queueProgress().head;
    f.service.prioritizeTimeline(id)();
    expect(f.app.store.queueProgress().head).toBe(head);
    expect(f.runtime.inputs).toHaveLength(0);
  } finally {
    gate.resolve();
    f.close();
  }
});

for (const backend of ["codex", "pi"] as const) {
  const title = `${backend} native image refs survive cold sync, offline progress and replay`;
  test(
    title,
    async () => {
      if (backend === "pi" && !process.env.GROVE_TIMELINE_CHILD) {
        const home = mkdtempSync(join(tmpdir(), "grove-pi-timeline-"));
        try {
          const child = Bun.spawn(
            [process.execPath, "test", import.meta.path, "-t", title],
            {
              env: {
                PATH: process.env.PATH,
                HOME: home,
                CODEX_HOME: join(home, "codex"),
                PI_CODING_AGENT_DIR: join(home, "pi"),
                GROVE_TIMELINE_CHILD: "1",
              },
              stdout: "inherit",
              stderr: "inherit",
            },
          );
          expect(await child.exited).toBe(0);
        } finally {
          rmSync(home, { recursive: true, force: true });
        }
        return;
      }
      const f = await fixture(),
        pause = Promise.withResolvers<void>();
      let reader:
        | import("./codex").CodexRuntime
        | import("./pi").PiRuntime
        | undefined;
      try {
        const { mkdir, writeFile, readFile } = await import("node:fs/promises");
        const { default: sharp } = await import("sharp");
        const png = await sharp({
          create: { width: 9, height: 6, channels: 3, background: "blue" },
        })
          .png()
          .toBuffer();
        const thread = crypto.randomUUID();
        const texts = Array.from({ length: 105 }, (_, i) =>
          i % 3 ? "same" : `Message ${i}`,
        );
        const ids: string[] = [];
        if (backend === "pi") {
          const { PiRuntime } = await import("./pi");
          const { openPiStorage } = await import("./pi-storage");
          const { createSession, ROOT_CONVERSATION_ID } =
            await import("@earendil-works/pi-durable");
          const { BACKGROUND_CONTEXT: ctx } =
            await import("@earendil-works/chord/context");
          const agentDir = process.env.PI_CODING_AGENT_DIR!,
            dir = join(agentDir, "grove-durable");
          await mkdir(dir, { recursive: true });
          const storage = await openPiStorage(join(dir, thread + ".sqlite")),
            session = createSession(storage);
          try {
            await storage.commit(
              [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }],
              ctx,
            );
            await session.commit(async (tx) => {
              for (const [i, text] of texts.entries()) {
                const entry = await tx.appendEntry(ROOT_CONVERSATION_ID, {
                  kind: "grove.input",
                  data: { operation: "op" + i },
                  model: [
                    {
                      role: "user",
                      timestamp: i,
                      content: [
                        { type: "text", text },
                        ...([2, 101].includes(i)
                          ? [
                              {
                                type: "image" as const,
                                mimeType: "image/png",
                                data:
                                  i === 2 ? png.toString("base64") : "bad-data",
                              },
                            ]
                          : []),
                      ],
                    },
                  ],
                });
                ids.push(String(entry.id));
              }
            }, ctx);
          } finally {
            await session.close(ctx);
          }
          reader = new PiRuntime({
            agentDir,
            tool: async () => {
              throw Error("unexpected tool");
            },
          });
        } else {
          const { CodexRuntime } = await import("./codex");
          const path = join(f.directory, "private-image.png");
          await writeFile(path, png);
          await writeFile(
            join(f.directory, ".fake-app-server-control.json"),
            JSON.stringify({
              historyItems: texts.map((text, i) => {
                const id = "item" + i;
                ids.push(id);
                return {
                  turnId: "turn",
                  item: {
                    id,
                    type: "userMessage",
                    clientId: "op" + i,
                    content: [
                      { type: "text", text, text_elements: [] },
                      ...([2, 101].includes(i)
                        ? [
                            {
                              type: "localImage",
                              path: i === 2 ? path : path + ".unavailable",
                            },
                          ]
                        : []),
                    ],
                  },
                };
              }),
            }),
          );
          reader = new CodexRuntime({
            cwd: f.directory,
            origin: () => f.origin,
            codexPath: join(import.meta.dir, "../tests/fake-codex.mjs"),
            env: {
              ...Object.fromEntries(
                Object.keys(process.env).map((k) => [k, undefined]),
              ),
              PATH: process.env.PATH,
              HOME: f.directory,
              CODEX_HOME: join(f.directory, "codex"),
              FAKE_SERVER_ROOT: f.directory,
            },
          });
        }
        // Only native reads use the real adapter. No native execution handle.
        f.app.store.track(
          {
            id: "cold",
            threadId: thread,
            backend,
            project: fixtureProjects[0],
            role: "orc",
            title: "cold",
            model: "sol",
            effort: "medium",
            serviceTier: "default",
            token: "fixture",
            closed: false,
            state: "idle",
            messages: [],
            questions: [],
            deliveries: [],
          },
          true,
        );
        f.app.store.flush();
        const native = reader;
        let originals = 0;
        f.runtime.historyMessages = async (t, c) => {
          if (c) await pause.promise;
          return native.historyMessages(t, c);
        };
        Object.assign(f.runtime, {
          historyImage: async (t: string, id: string) => {
            originals++;
            if (originals === 1) throw Error("temporarily unavailable");
            return native.historyImage(t, id);
          },
        });
        f.restart();
        const pull = async (previous?: QueueSyncPage) =>
          queueSyncPageSchema.parse(
            await (
              await f.call(
                "/api/queue-sync?after=" +
                  (previous?.events.at(-1)?.sequence ?? 0),
                f.session,
                "GET",
                undefined,
                previous ? binding(previous) : {},
              )
            ).json(),
          );
        await pull();
        const view = () => timelineView(f.app, "cold");
        await untilTimeline(() => view().messages.length === 100);
        const first = await pull();
        expect(view().status).toBe("loading");
        pause.resolve();
        await untilTimeline(() => view().status === "ready");
        const resumed = await pull(first);
        const replay = (events: QueueSyncPage["events"]) =>
          events
            .flatMap((e) =>
              "timeline" in e.change ? (e.change.timeline?.upsert ?? []) : [],
            )
            .sort((a, b) => a.position - b.position)
            .map((r) => r.item);
        const rows = replay([...first.events, ...resumed.events]);
        expect(rows.map((m) => m.id)).toEqual(ids);
        expect(rows.map((m) => m.text)).toEqual(texts);
        expect(rows).toEqual(view().messages);
        expect(rows.filter((m) => m.images?.length)).toHaveLength(2);
        const ref = rows[2].images![0];
        expect(ref.id).toMatch(/^[0-9a-f]{64}$/);
        expect(ref.availability).toBeUndefined();
        expect(JSON.stringify(rows)).not.toContain("private-image.png");
        expect(originals).toBe(0);
        f.restart();
        expect(view().messages).toEqual(rows);
        expect(replay((await pull()).events)).toEqual(rows);
        expect(originals).toBe(0);
        const get = (image: string, kind: string, session = f.session) =>
          f.call(
            `/api/images/${image}/${kind}?agent=${first.instanceId}:cold`,
            session,
            "GET",
            undefined,
            { "X-Grove-Peer": first.instanceId },
          );
        expect((await get(ref.id, "original", "")).ok).toBe(false);
        expect(originals).toBe(0);
        expect((await get(ref.id, "preview")).status).toBe(404);
        const preview = await get(ref.id, "preview");
        expect(preview.headers.get("content-type")).toBe("image/webp");
        expect(
          (await sharp(Buffer.from(await preview.arrayBuffer())).metadata())
            .width,
        ).toBe(9);
        expect(
          Buffer.from(await (await get(ref.id, "original")).arrayBuffer()),
        ).toEqual(png);
        expect((await get(rows[101].images![0].id, "original")).status).toBe(
          404,
        );
        expect(view().messages).toEqual(rows);
        expect(originals).toBe(4);
        expect(f.runtime.inputs).toHaveLength(0);
        if (backend === "codex")
          expect(
            await readFile(
              join(f.directory, ".fake-app-server-requests.jsonl"),
              "utf8",
            ),
          ).not.toMatch(/"(thread\/(start|resume)|turn\/(start|steer))"/);
        console.log(
          backend,
          "native timeline",
          rows.length,
          "rows, 2 opaque image refs, 0 eager reads, 0 sends",
        );
      } finally {
        pause.resolve();
        await reader?.close();
        f.close();
      }
    },
    15000,
  );
}
