import { timelineChangeSchema } from "./timeline-contract";
import { z } from "zod";
import {
  agent,
  deliverySchema,
  detailSchema,
  queueProgressSchema,
} from "./chord-contract";

export { queueProgressSchema };
const identity = z.string().min(1);
const cursor = z.number().int().nonnegative();
export const enqueueFollowUpResultSchema = detailSchema.extend({
  queueProgress: queueProgressSchema,
});
export const lookupFollowUpResultSchema = deliverySchema
  .extend({ queueProgress: queueProgressSchema })
  .nullable();
export type LookupFollowUpResult = z.infer<typeof lookupFollowUpResultSchema>;
export type QueueProgress = z.infer<typeof queueProgressSchema>;
export const queueChangeSchema = z
  .object({
    paused: z.boolean(),
    canContinue: z.boolean(),
    upsert: z.array(
      z.object({ position: cursor, item: deliverySchema }).strict(),
    ),
    remove: z.array(identity),
  })
  .strict();
export const sessionChangeSchema = z
  .object({
    session: agent
      .extend({ position: cursor, closed: z.literal(false) })
      .nullable(),
  })
  .strict();
export type SessionChange = z.infer<typeof sessionChangeSchema>;
export const queueSyncPageSchema = z
  .object({
    instanceId: identity,
    userId: identity,
    generation: identity,
    expiresAt: z.number().int().nonnegative(),
    head: cursor,
    events: z.array(
      z
        .object({
          sequence: cursor.positive(),
          sessionId: identity,
          change: z.union([
            queueChangeSchema,
            timelineChangeSchema,
            sessionChangeSchema,
          ]),
        })
        .strict(),
    ),
    hasMore: z.boolean(),
  })
  .strict();
export type QueueSyncPage = z.infer<typeof queueSyncPageSchema>;
