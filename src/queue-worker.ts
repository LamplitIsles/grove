import { makeWorker } from "@livestore/adapter-web/worker";
import { Effect, Option, Stream, SubscriptionRef } from "effect";
import { UnknownError } from "@livestore/common";
import type { SyncBackend } from "@livestore/common/sync";
import {
  EventSequenceNumber,
  type LiveStoreEvent,
} from "@livestore/common/schema";
import { queueSyncPageSchema } from "./queue-contract";
import { queueSchema } from "./queue-schema";
import { z } from "zod";

const backend: SyncBackend.SyncBackendConstructor = ({ storeId, payload }) =>
  Effect.gen(function* () {
    const { instanceId, userId, generation } = z
      .object({
        instanceId: z.string(),
        userId: z.string(),
        generation: z.string(),
      })
      .parse(payload);
    const channel = new BroadcastChannel(storeId);
    const controller = new AbortController();
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        controller.abort();
        channel.close();
      }),
    );
    const isConnected = yield* SubscriptionRef.make(true);
    const headers = {
      "X-Grove-Queue-Instance": instanceId,
      "X-Grove-Queue-User": userId,
      "X-Grove-Queue-Generation": generation,
    };
    return {
      isConnected,
      connect: Effect.void,
      ping: Effect.void,
      metadata: {
        name: "grove-queue",
        description: "Read committed queue changes",
      },
      supports: { pullPageInfoKnown: false, pullLive: true },
      push: () =>
        Effect.fail(new UnknownError({ cause: new Error("Read-only queue") })),
      pull: (cursor, opts) => {
        async function* pages() {
          let after = Option.isSome(cursor)
            ? Number(cursor.value.eventSequenceNumber)
            : 0;
          let wait = false,
            delay = 500;
          while (!controller.signal.aborted) {
            try {
              const response = await fetch(
                `/api/queue-sync?after=${after}&wait=${wait ? 1 : 0}`,
                {
                  headers,
                  redirect: "error",
                  signal: AbortSignal.any([
                    controller.signal,
                    AbortSignal.timeout(30000),
                  ]),
                },
              );
              if ([401, 409].includes(response.status)) {
                channel.postMessage({ error: (await response.json()).error });
                return;
              }
              if (!response.ok) throw new Error("Queue read failed");
              const page = queueSyncPageSchema.parse(await response.json());
              if (
                page.instanceId !== instanceId ||
                page.userId !== userId ||
                page.generation !== generation
              ) {
                channel.postMessage({ error: "identity_mismatch" });
                return;
              }
              // A retried page can overlap a previously committed prefix.
              const fresh = page.events.filter(
                (event) => event.sequence > after,
              );
              const batch = fresh.map(({ sequence, sessionId, change }, i) => {
                if (sequence !== after + i + 1)
                  throw new Error("Queue sequence gap");
                const eventEncoded: LiveStoreEvent.Global.Encoded = {
                  name:
                    "session" in change
                      ? "v1.SessionChanged"
                      : "timeline" in change
                        ? "v1.TimelineChanged"
                        : "v1.QueueChanged",
                  args: { sequence, sessionId, change },
                  clientId: "grove",
                  sessionId: "grove",
                  seqNum: EventSequenceNumber.Global.make(sequence),
                  parentSeqNum: EventSequenceNumber.Global.make(sequence - 1),
                };
                return { eventEncoded, metadata: Option.none() };
              });
              after += batch.length;
              channel.postMessage({
                head: page.head,
                expiresAt: page.expiresAt,
              });
              delay = 500;
              yield {
                batch,
                pageInfo: page.hasMore
                  ? { _tag: "MoreUnknown" as const }
                  : { _tag: "NoMore" as const },
              };
              if (!opts?.live && !page.hasMore) return;
              wait = !page.hasMore;
            } catch {
              if (controller.signal.aborted) return;
              channel.postMessage({ error: "offline" });
              await new Promise((resolve) => setTimeout(resolve, delay));
              delay = Math.min(10000, delay * 2);
              wait = false;
            }
          }
        }
        return Stream.fromAsyncIterable(
          pages(),
          (cause) => new UnknownError({ cause }),
        );
      },
    };
  });
makeWorker({ schema: queueSchema, sync: { backend } });
