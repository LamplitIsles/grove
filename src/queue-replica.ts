import { Deferred, Effect } from "effect";
import { createStorePromise, makeShutdownDeferred } from "@livestore/livestore";
import { makePersistedAdapter } from "@livestore/adapter-web";
import QueueWorker from "./queue-worker?worker";
import QueueSharedWorker from "@livestore/adapter-web/shared-worker?sharedworker";
import {
  queueSchema,
  entries,
  openSessions,
  sessions,
  progress,
  timelines,
  timelineItems,
  timelineQuestions,
} from "./queue-schema";
import { queueSyncPageSchema } from "./queue-contract";
import type { Agent, Delivery, Message, Question } from "./contracts";

export type TimelineView = {
  sessionId: string;
  threadId: string | null;
  status: string;
  messages: Message[];
  questions: Question[];
};
export type TimelineReader = (
  sessionId: string,
  show: (view: TimelineView | null) => void,
) => () => void;

export type QueueView = {
  items: Delivery[];
  paused: boolean;
  canContinue: boolean;
  ready: boolean;
  generation: string;
  sequence: number;
};
const prefix = "grove-queue-";
const bindingKey = "flickgrove/queue-replica";
const retired = "flickgrove/retired-queue/";
type Binding = {
  instanceId: string;
  userId: string;
  generation: string;
  storeId: string;
};
function binding(): Binding | null {
  try {
    const value = JSON.parse(localStorage.getItem(bindingKey) ?? "null");
    if (
      !value ||
      !/^grove-queue-[a-f0-9-]{36}$/.test(value.storeId) ||
      localStorage.getItem(retired + value.storeId)
    )
      return null;
    return value;
  } catch {
    return null;
  }
}

async function erase(id: string) {
  if (!/^grove-queue-[a-f0-9-]{36}$/.test(id)) return;
  try {
    const root = await navigator.storage.getDirectory();
    const directories = root as FileSystemDirectoryHandle & {
      keys(): AsyncIterable<string>;
    };
    for await (const name of directories.keys()) {
      if (name.startsWith("livestore-" + id + "@"))
        await root.removeEntry(name, { recursive: true });
    }
    localStorage.removeItem(retired + id);
  } catch {
    // Another tab may still be releasing the SQLite handles.
    setTimeout(() => {
      if (localStorage.getItem(retired + id)) void erase(id);
    }, 5000);
  }
}

// A fresh login can mount a replacement watcher before sign-out returns.
const signingOut = new Set<string>();

export function retireQueue(userId: string) {
  const old = binding();
  if (old?.userId !== userId) return;
  localStorage.removeItem(bindingKey);
  try {
    localStorage.setItem(retired + old.storeId, "1");
  } catch {
    // The detached directory can still be removed when storage is full.
  }
  void erase(old.storeId);
}

export function watchQueue(
  userId: string,
  show: (view: QueueView | null) => void,
  signedOut: () => void,
  list: (instanceId: string, agents: Agent[]) => void,
  applied: (generation: string, sequence: number) => void,
  attach: (reader: TimelineReader | undefined) => void,
) {
  const abort = new AbortController();
  let current: string | undefined;
  let scope: Binding | undefined;
  let expires: ReturnType<typeof setTimeout>;
  let channel: BroadcastChannel | undefined;
  let unsubscribe: (() => void) | undefined;
  let release: (() => void) | undefined;
  let expected = 0,
    online = false;
  let render = () => {};
  const changed = (e: StorageEvent) => {
    if (e.key !== bindingKey) return;
    const active = binding();
    if (
      !active ||
      active.userId !== userId ||
      (scope && active.storeId !== scope.storeId)
    )
      end(false);
  };
  function stop() {
    if (abort.signal.aborted) return;
    abort.abort();
    clearTimeout(expires);
    window.removeEventListener("storage", changed);
    unsubscribe?.();
    channel?.close();
    release?.();
  }
  function end(clear: boolean) {
    if (abort.signal.aborted) return;
    stop();
    show(null);
    try {
      if (clear && scope && binding()?.storeId === scope.storeId)
        retireQueue(userId);
    } finally {
      signedOut();
    }
  }
  function expiry(at: number) {
    clearTimeout(expires);
    expires = setTimeout(
      () => {
        if (at > Date.now()) expiry(at);
        else end(false);
      },
      Math.min(at - Date.now(), 2147483647),
    );
  }
  async function start() {
    for (const k of Object.keys(localStorage))
      if (k.startsWith(retired)) void erase(k.slice(retired.length));
    const response = await fetch("/api/queue-sync", {
      cache: "no-store",
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]),
    });
    if (abort.signal.aborted) return;
    if (response.status === 401) {
      const reason = await response.json();
      if (reason.error === "session_revoked" && !abort.signal.aborted)
        retireQueue(userId);
      return end(false);
    }
    if (!response.ok) throw new Error("Queue unavailable");
    const page = queueSyncPageSchema.parse(await response.json());
    if (abort.signal.aborted) return;
    if (page.userId !== userId) {
      retireQueue(userId);
      return end(false);
    }
    const { instanceId, generation } = page;
    const identity = { instanceId, generation, userId };
    await navigator.locks.request(bindingKey, () => {
      if (abort.signal.aborted) return;
      const old = binding();
      if (
        old &&
        (old.instanceId !== instanceId ||
          old.userId !== userId ||
          old.generation !== generation ||
          signingOut.has(old.storeId))
      )
        retireQueue(old.userId);
      scope = binding() ?? {
        ...identity,
        storeId: prefix + crypto.randomUUID(),
      };
      localStorage.setItem(bindingKey, JSON.stringify(scope));
    });
    if (!scope || abort.signal.aborted) return;
    if (binding()?.storeId !== scope.storeId) return end(false);

    expected = page.head;
    online = true;
    expiry(page.expiresAt);
    const { storeId } = scope;
    channel = new BroadcastChannel(storeId);
    channel.onmessage = ({ data }) => {
      if (abort.signal.aborted) return;
      if (data.error && data.error !== "offline") {
        end(
          ["session_revoked", "identity_mismatch", "cursor_ahead"].includes(
            data.error,
          ),
        );
        return;
      }
      online = !data.error;
      if (online) {
        expected = Math.max(expected, data.head);
        expiry(data.expiresAt);
      }
      render();
    };
    // Reload can race OPFS handle release. The adapter can signal shutdown
    // while its initial store promise is still pending.
    const attempt = new AbortController();
    release = () => attempt.abort();
    const shutdownDeferred = Effect.runSync(makeShutdownDeferred);
    const stopped = Effect.runPromiseExit(Deferred.await(shutdownDeferred), {
      signal: attempt.signal,
    }).then(() => undefined);
    const store = await Promise.race([
      stopped,
      createStorePromise({
        signal: attempt.signal,
        shutdownDeferred,
        storeId,
        schema: queueSchema,
        disableDevtools: true,
        syncPayload: identity,
        adapter: makePersistedAdapter({
          worker: QueueWorker,
          sharedWorker: QueueSharedWorker,
          storage: { type: "opfs" },
        }),
      }),
    ]);
    if (abort.signal.aborted) return;
    if (!store) throw new Error("Replica stopped during startup");
    attach((sessionId, display) => {
      const header = timelines.where({ sessionId });
      const update = () => {
        if (abort.signal.aborted) return;
        const meta = store.query(header)[0];
        if (!meta) return display(null);
        display({
          sessionId,
          threadId: meta.threadId,
          status: meta.status,
          messages: store
            .query(
              timelineItems.where({ sessionId }).orderBy("position", "asc"),
            )
            .map((row) => JSON.parse(row.message)),
          questions: store
            .query(timelineQuestions.where({ sessionId }))
            .map((row) => JSON.parse(row.question)),
        });
      };
      return store.subscribe(header, update);
    });
    // A cold replay can span many pages. Validate navigation only after the
    // initial committed prefix, so an older page cannot retire a valid route.
    const sessionRows = openSessions.orderBy("position", "asc");
    let watching = false;
    let stopList: (() => void) | undefined;
    render = () => {
      if (abort.signal.aborted) return;
      const sequence = store.query(progress.where({ id: 1 }))[0]?.sequence ?? 0;
      if (!watching && sequence >= page.head) {
        watching = true;
        stopList = store.subscribe(sessionRows, (rows) => {
          if (abort.signal.aborted) return;
          list(
            instanceId,
            rows.map((row) => JSON.parse(row.summary)),
          );
        });
      }
      applied(generation, sequence);
      if (!current) return;
      if (!current.startsWith(instanceId + ":")) {
        show(null);
        return;
      }
      const meta = store.query(sessions.where({ sessionId: current }))[0];
      const rows = store.query(
        entries.where({ sessionId: current }).orderBy("position", "asc"),
      );
      show({
        items: rows.map((r) => JSON.parse(r.item)),
        paused: meta?.paused ?? false,
        canContinue: meta?.canContinue ?? false,
        ready: online && sequence >= expected,
        sequence,
        generation,
      });
    };
    const stopProgress = store.subscribe(progress.where({ id: 1 }), render);
    unsubscribe = () => {
      stopProgress();
      stopList?.();
    };
    render();
    await stopped;
    if (!abort.signal.aborted) throw new Error("Replica stopped");
  }
  async function connect() {
    try {
      await start();
    } catch {
      if (abort.signal.aborted) return;
      console.warn("Workspace synchronization unavailable");
      render = () => {};
      attach(undefined);
      unsubscribe = undefined;
      release?.();
      channel?.close();
      setTimeout(() => {
        if (!abort.signal.aborted) void connect();
      }, 3000);
    }
  }
  window.addEventListener("storage", changed);
  void connect();
  return {
    async signOut(request: () => Promise<void>) {
      const original = scope ?? binding();
      const id = original?.userId === userId ? original.storeId : undefined;
      if (id) signingOut.add(id);
      try {
        await request();
        const target = id ?? scope?.storeId;
        if (target && binding()?.storeId === target) retireQueue(userId);
      } finally {
        if (id) signingOut.delete(id);
      }
    },
    select(id: string | undefined) {
      current = id;
      show(null);
      render();
    },
    stop,
  };
}
