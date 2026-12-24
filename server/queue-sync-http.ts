import { browserOrigin } from "./browser-origin";
import { qualify, type HostService } from "./hosts";
import type { GroveAuth, HumanSession } from "./auth";
import type { QueueSyncPage } from "../src/queue-contract";
const respond = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

/** A wakeup is only a hint; every response is read from the committed ledger. */
export async function queueSyncHttp(
  request: Request,
  service: HostService,
  origins: string[],
  auth?: GroveAuth,
): Promise<Response> {
  if (!browserOrigin(request, origins))
    return respond({ error: "wrong_origin" }, 403);
  if (request.method !== "GET") return respond({ error: "method_denied" }, 405);
  if (!auth) return respond({ error: "authentication_required" }, 401);
  const store = service.workspace.store;
  const unavailable = () => respond({ error: "unavailable" }, 503);
  const human = await auth.session(request.headers);
  if (store.closed.aborted) return unavailable();
  if (!human) return respond({ error: "authentication_required" }, 401);
  const url = new URL(request.url);
  if (
    [...url.searchParams.keys()].some(
      (key) => key !== "after" && key !== "wait",
    ) ||
    url.searchParams.getAll("after").length > 1 ||
    url.searchParams.getAll("wait").length > 1
  )
    return respond({ error: "invalid_request" }, 400);
  const raw = url.searchParams.get("after") ?? "0";
  const after = Number(raw);
  const wait = url.searchParams.get("wait") ?? "0";
  if (
    !/^(0|[1-9][0-9]*)$/.test(raw) ||
    !Number.isSafeInteger(after) ||
    !["0", "1"].includes(wait)
  )
    return respond({ error: "invalid_cursor" }, 400);
  const progress = store.queueProgress();
  const instanceId = service.identity.id;
  const binding = [
    request.headers.get("x-grove-queue-instance"),
    request.headers.get("x-grove-queue-user"),
    request.headers.get("x-grove-queue-generation"),
  ];
  if (
    (after > 0 || binding.some((value) => value !== null)) &&
    (binding[0] !== instanceId ||
      binding[1] !== human.user.id ||
      binding[2] !== progress.generation)
  )
    return respond({ error: "identity_mismatch" }, 409);
  if (after > progress.head) return respond({ error: "cursor_ahead" }, 409);
  let revoked = false;
  let wake!: () => void;
  const pending = new Promise<void>((resolve) => {
    wake = resolve;
  });
  const unobserve = service.workspace.subscribe(wake);
  const unsubscribeTimeline = service.workspace.timeline.subscribe(wake);
  const unbind = auth.onRevoke((userId, sessionId) => {
    if (
      userId === human.user.id &&
      (!sessionId || sessionId === human.sessionId)
    ) {
      revoked = true;
      wake();
    }
  });
  const signal = AbortSignal.any([request.signal, store.closed]);
  signal.addEventListener("abort", wake, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const active = async (): Promise<HumanSession | Response> => {
    if (revoked) return respond({ error: "session_revoked" }, 401);
    const current = await auth.session(request.headers);
    if (revoked) return respond({ error: "session_revoked" }, 401);
    if (
      current &&
      current.sessionId === human.sessionId &&
      current.user.id === human.user.id &&
      current.expiresAt > Date.now() &&
      auth.sessionActive(human.sessionId)
    )
      return current;
    if (
      Date.now() >= human.expiresAt ||
      (current && current.expiresAt <= Date.now())
    )
      return respond({ error: "session_expired" }, 401);
    return respond({ error: "session_revoked" }, 401);
  };
  try {
    if (!auth.sessionActive(human.sessionId))
      return respond(
        {
          error:
            Date.now() >= human.expiresAt
              ? "session_expired"
              : "session_revoked",
        },
        401,
      );
    service.workspace.startTimeline();
    if (progress.head === after && wait === "1" && !request.signal.aborted) {
      timer = setTimeout(
        wake,
        Math.min(20_000, Math.max(0, human.expiresAt - Date.now())),
      );
      await pending;
    }
    if (store.closed.aborted) return unavailable();
    if (request.signal.aborted) return respond({ error: "cancelled" }, 408);
    const session = await active();
    if (store.closed.aborted) return unavailable();
    if (session instanceof Response) return session;
    const latest = store.queueProgress();
    if (latest.generation !== progress.generation)
      return respond({ error: "identity_mismatch" }, 409);
    // Re-read after the final auth await so a concurrent close cannot leak a retired payload.
    const events = store.syncPage(after);
    const page: QueueSyncPage = {
      instanceId,
      userId: session.user.id,
      generation: latest.generation,
      expiresAt: session.expiresAt,
      head: latest.head,
      events: events.map(({ sequence, sessionId, change }) => ({
        sequence,
        sessionId: qualify(instanceId, sessionId),
        change:
          "session" in change && change.session
            ? {
                session: {
                  ...change.session,
                  id: qualify(instanceId, sessionId),
                  ownerId: change.session.ownerId
                    ? qualify(instanceId, change.session.ownerId)
                    : undefined,
                  hostId: instanceId,
                },
              }
            : "timeline" in change && change.timeline
              ? {
                  timeline: {
                    ...change.timeline,
                    upsert: change.timeline.upsert.map((row) => ({
                      ...row,
                      item: service.qualifyMessage(row.item),
                    })),
                  },
                }
              : change,
      })),
      hasMore: (events.at(-1)?.sequence ?? after) < latest.head,
    };
    return respond(page);
  } finally {
    if (timer) clearTimeout(timer);
    signal.removeEventListener("abort", wake);
    unbind();
    unsubscribeTimeline();
    unobserve();
  }
}
