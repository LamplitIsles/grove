import { z } from "zod";
import { detailSchema, messageSchema } from "./chord-contract";

// Positions are scoped to a native thread. Earlier pages can be prepended
// without renumbering already published items.
export const timelineChangeSchema = z
  .object({
    timeline: z
      .object({
        threadId: z.string().min(1).nullable(),
        status: z.enum(["loading", "ready", "error"]),
        upsert: z.array(
          z
            .object({
              position: z.number().int(),
              item: messageSchema,
            })
            .strict(),
        ),
        remove: z.array(z.string().min(1)),
        questions: z.array(detailSchema.shape.questions.element).optional(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type TimelineChange = z.infer<typeof timelineChangeSchema>;
