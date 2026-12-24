import {
  hostNamed,
  method,
  remote,
  type JsonValue,
  type JsonRepresentation,
} from "@earendil-works/chord";
import { z } from "zod";
import type { Detail, Human, Snapshot } from "./contracts";

export type SendResult = Detail;
export const queueProgressSchema = z
  .object({
    generation: z.string().min(1),
    head: z.number().int().nonnegative(),
  })
  .strict();

export type BrowserDetail = Detail & {
  queueProgress: z.infer<typeof queueProgressSchema>;
};
export type View = {
  snapshot: Omit<Snapshot, "agents">;
  details: Record<string, BrowserDetail>;
  users?: Human[];
};
export type Receipt = {
  operationId: string;
  attemptId?: string;
  state: "accepted" | "rejected";
  turnId: string | null;
  error: string | null;
};
const id = z.string().min(1).max(500);
const text = z.string().trim().min(1).max(100_000);
export const imageSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  name: z.string().max(200),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  bytes: z.number().int().nonnegative(),
  mediaType: z.string(),
  availability: z.literal("missing").optional(),
});
export const fileSchema = z
  .object({
    id: z.string().regex(/^[a-f0-9]{64}$/),
    name: z.string().min(1).max(200),
    bytes: z.number().int().nonnegative().max(100_000_000),
  })
  .strict();
export const answerSchema = z.object({ questionId: id, answer: text });
const defaults = z.object({
  backend: z.enum(["codex", "pi"]).default("codex"),
  provider: id.optional(),
  model: id,
  effort: id,
});
export const settingsSchema = z.object({
  fast: z.boolean(),
  orc: defaults,
});
export const submissionEnvelopeSchema = z.discriminatedUnion("source", [
  z
    .object({
      source: z.literal("user"),
      text: z.string().max(100_000),
      images: z.array(imageSchema).max(5).optional(),
      files: z.array(fileSchema).max(6).optional(),
    })
    .strict()
    .refine(
      (p) =>
        p.text.trim().length > 0 || !!p.images?.length || !!p.files?.length,
      "Write a message or choose an attachment",
    ),
  z
    .object({
      source: z.literal("question"),
      answers: z.array(answerSchema).min(1),
    })
    .strict(),
]);
export const inputs = {
  select: z.object({ ids: z.array(id).max(100) }),
  identity: z.object({}),
  projects: z.object({ environment: id.optional() }),
  environments: z.object({}),
  historyProjects: z.object({}),
  models: z.object({}).strict(),
  weekly: z.object({}).strict(),
  history: z.object({
    project: id,
    query: z.string(),
    cursor: id.optional(),
  }),
  historySession: z.object({ project: id, threadId: id }),
  resumeHistory: z.object({
    project: id,
    threadId: id,
    archived: z.boolean(),
  }),
  detail: z.object({ id }),
  skills: z.object({ id }),
  createOrc: z.object({
    project: id,
    settings: settingsSchema,
  }),
  reserveSubmission: z.object({ id }).strict(),
  reserveRetry: z
    .object({ id, operationId: z.string().min(1).max(120) })
    .strict(),
  inspectRetry: z
    .object({
      id,
      operationId: z.string().min(1).max(120),
      envelope: submissionEnvelopeSchema,
    })
    .strict(),
  finalizeSubmission: z
    .object({
      id,
      operationId: z.string().min(1).max(120),
      envelope: submissionEnvelopeSchema,
      predecessor: submissionEnvelopeSchema.optional(),
    })
    .strict(),
  send: z
    .object({
      id,
      text: z.string().max(100_000),
      images: z.array(imageSchema).max(5).optional(),
      files: z.array(fileSchema).max(6).optional(),
      operationId: z.string().min(1).max(120),
      predecessor: submissionEnvelopeSchema.optional(),
      claimToken: z
        .string()
        .regex(/^[A-Za-z0-9_-]{43}$/)
        .optional(),
    })
    .strict()
    .refine(
      (p) => p.text.trim().length || p.images?.length || p.files?.length,
      "Write a message or choose an attachment",
    ),
  retryDelivery: z.object({ id, deliveryId: id }),
  deleteFailedSubmission: z
    .object({ id, operationId: z.string().min(1).max(120) })
    .strict(),
  lookup: z.object({ id, operationId: z.string().min(1).max(120) }),
  enqueueFollowUp: z
    .object({
      id,
      text: z.string().max(100_000),
      images: z.array(imageSchema).max(5).optional(),
      files: z.array(fileSchema).max(6).optional(),
      operationId: z.string().min(1).max(120),
    })
    .strict()
    .refine(
      (p) => p.text.trim().length || p.images?.length || p.files?.length,
      "Write a message or choose an attachment",
    ),
  cancelFollowUp: z
    .object({ id, operationId: z.string().min(1).max(120) })
    .strict(),
  lookupFollowUp: z
    .object({ id, operationId: z.string().min(1).max(120) })
    .strict(),
  inspectFollowUp: z
    .object({ id, operationId: z.string().min(1).max(120) })
    .strict(),
  resumeFollowUps: z.object({ id }).strict(),
  answerBatch: z.object({
    id,
    answers: z.array(answerSchema).min(1),
    operationId: z.string().min(1).max(120),
    predecessor: submissionEnvelopeSchema.optional(),
    claimToken: z
      .string()
      .regex(/^[A-Za-z0-9_-]{43}$/)
      .optional(),
  }),
  stop: z.object({ id, turnId: id }),
  updateSettings: z
    .object({ id, provider: id.optional(), model: id, effort: id })
    .strict(),
  updateTreeFast: z
    .object({ id, fast: z.boolean(), retry: z.boolean().optional() })
    .strict(),
  rename: z.object({ id, title: z.string().max(1000) }),
  abandonCloseCandidate: z.object({ id }).strict(),
  closeStatus: z.object({ id }).strict(),
  closeTree: z
    .object({
      id,
      abandonUnknownOperationIds: z.array(id).min(1).optional(),
      confirmRisks: z.literal(true).optional(),
    })
    .strict(),
};
// "open" describes the current state; it is not a receipt for an earlier close.
export const closeStatusSchema = z
  .object({ status: z.enum(["closed", "open", "unknown"]) })
  .strict();
export type CloseStatus = z.infer<typeof closeStatusSchema>;
export const abandonCloseSchema = z.discriminatedUnion("closed", [
  z.object({
    closed: z.literal(true),
    unknownOperationIds: z.array(id).length(0),
  }),
  z.object({
    closed: z.literal(false),
    unknownOperationIds: z.array(id).min(1),
  }),
]);
export type Method = keyof typeof inputs;
export const inspectRetrySchema = z
  .object({
    operationId: z.string().min(1).max(120),
    supersededBy: z.string().min(1).max(120),
  })
  .strict()
  .nullable();
// Chord transport errors do not prove whether a call reached the server. Only a
// complete application response can establish an explicit rejection.
export type GroveResult =
  | { ok: true; value: JsonValue }
  | { ok: false; outcome: "rejected" | "unknown"; error: string };
// Chord understands JSON Schema directly; its TypeBox static marker supplies
// compile-time types without adding a direct runtime dependency.
const emptyInput = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const;
const callInput = {
  type: "object",
  properties: { member: { type: "string" }, input: {} },
  required: ["member", "input"],
  additionalProperties: false,
} as const as {
  readonly type: "object";
  readonly properties: {
    readonly member: { readonly type: "string" };
    readonly input: {};
  };
  readonly required: readonly ["member", "input"];
  readonly additionalProperties: false;
  readonly "~unsafe": { member: Method; input: JsonValue };
};
const callResult = {
  anyOf: [
    {
      type: "object",
      properties: { ok: { const: true }, value: {} },
      required: ["ok", "value"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        ok: { const: false },
        outcome: { enum: ["rejected", "unknown"] },
        error: { type: "string" },
      },
      required: ["ok", "outcome", "error"],
      additionalProperties: false,
    },
  ],
} as const as unknown as {
  readonly anyOf: readonly object[];
  readonly "~unsafe": GroveResult;
};
export const Grove = remote("flickgrove.workspace", {
  version: 1,
  input: emptyInput,
  host: hostNamed("server"),
  variants: {
    default: {
      state: { view: {} },
      methods: { execute: method(callInput, callResult) },
    },
  },
});
export const receiptSchema = z.object({
  attemptId: id.optional(),
  operationId: id,
  state: z.enum(["accepted", "rejected"]),
  turnId: z.string().nullable(),
  error: z.string().nullable(),
});
export const lookupSchema = receiptSchema.nullable();
// Domain fields are validated on both receiving boundaries; unknown engine fields never enter state.
const question = z.object({
  notificationText: z.string().max(300).optional(),
  recoveryRef: z.boolean().optional(),
  id,
  itemId: id,
  index: z.number(),
  title: z.string(),
  text: z.string(),
  options: z.array(
    z.object({ label: z.string(), description: z.string().optional() }),
  ),
  state: z.enum(["unanswered", "delegated", "answered"]),
  answer: z.string().optional(),
  at: z.number(),
});
const human = z.object({ id, name: z.string(), color: z.string() });
export const agent = z.object({
  participants: z
    .array(z.object({ user: human, lastSpokeAt: z.number() }))
    .optional(),
  userHandoff: z.object({ id, summary: z.string().min(1).max(300) }).optional(),
  finalFailure: z.object({ id }).optional(),
  backend: z.enum(["codex", "pi"]).optional(),
  provider: z.string().optional(),
  treeFast: z.boolean().optional(),
  treeFastBusy: z.boolean().optional(),
  treeFastError: z.string().optional(),
  id,
  reviewTarget: z
    .object({
      profile: z.enum(["standards", "spec", "high_risk_spec"]),
      spec: z.string(),
      fixedPoint: z.string(),
      reviewedHead: z.string(),
    })
    .optional(),
  researchQuestion: z.string().optional(),
  role: z.enum(["orc", "worker", "reviewer", "researcher"]),
  ownerId: id.optional(),
  hostId: id.optional(),
  project: z.object({
    alias: id,
    name: z.string(),
    path: z.string(),
    owner: z.string().nullable().optional(),
    worktree: z.boolean().optional(),
    environment: z
      .object({ id, name: z.string(), target: z.string() })
      .optional(),
  }),
  directoryBranch: z.string().optional(),
  title: z.string(),
  model: z.string(),
  effort: z.string(),
  serviceTier: z.string(),
  state: z.enum(["idle", "working", "stopping", "error"]),
  workUnconfirmed: z.boolean().optional(),
  currentExecution: z
    .object({
      state: z.enum(["idle", "working"]),
      lastInterrupted: z.literal(true).optional(),
    })
    .optional(),
  connection: z
    .object({
      state: z.enum(["connecting", "failed"]),
      error: z.string().optional(),
    })
    .optional(),
  lastInterrupted: z.boolean().optional(),
  closed: z.boolean(),
  questions: z.array(question),
  unansweredCount: z.number().optional(),
  recoveryCount: z.number().optional(),
  followUpPaused: z.boolean().optional(),
  followUpCount: z.number().int().nonnegative().optional(),
  threadId: id.optional(),
  turnId: id.optional(),
  execution: z
    .object({ kind: z.enum(["capacity", "error"]), retrying: z.boolean() })
    .optional(),
  workingSince: z.number().optional(),
  lastActivityAt: z.number().optional(),
  error: z.string().optional(),
  closeRequest: z.object({ reason: z.string() }).optional(),
  stop: z
    .object({
      turnId: id,
      status: z.enum(["pending", "unknown", "confirmed", "completed"]),
    })
    .optional(),
});
export const deliverySchema = z.object({
  supersededBy: id.optional(),
  author: human.optional(),
  mode: z.enum(["direct", "follow_up"]).optional(),
  attemptId: id.optional(),
  recoveryRef: z.boolean().optional(),
  id,
  text: z.string(),
  status: z.enum([
    "queued",
    "waiting",
    "cancelled",
    "sending",
    "sent",
    "failed",
    "uncertain",
  ]),
  images: z.array(imageSchema).optional(),
  files: z.array(fileSchema).optional(),
  source: z.enum(["user", "worker", "reviewer", "researcher", "question"]),
  questionIds: z.array(id),
  answers: z.array(answerSchema).optional(),
  at: z.number(),
  reportingWorkerId: id.optional(),
  reportingResearcherId: id.optional(),
  researchQuestion: z.string().optional(),
  reportingReviewerId: id.optional(),
  reviewTarget: agent.shape.reviewTarget,
  error: z.string().optional(),
  turnId: id.optional(),
});
export const followUpInspectionSchema = z.object({
  admission: z.enum(["accepted", "unknown"]),
  canContinue: z.boolean(),
  reason: z.enum([
    "ready",
    "admission_unknown",
    "turn_unconfirmed",
    "session_busy",
    "other_unresolved",
    "unavailable",
    "changed",
  ]),
  delivery: deliverySchema,
});
export type FollowUpInspection = z.infer<typeof followUpInspectionSchema>;
export const messageSchema = z.object({
  id,
  kind: z.enum(["progress", "result"]).optional(),
  questionItemId: id.optional(),
  author: human.optional(),
  provisional: z.boolean().optional(),
  clientId: id.optional(),
  bodyRef: z.string().optional(),
  delivery: deliverySchema.optional(),
  images: z.array(imageSchema).optional(),
  files: z.array(fileSchema).optional(),
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  at: z.number(),
  turnId: id.optional(),
});
export const detailSchema = agent.extend({
  deliveries: z.array(deliverySchema),
});
export const snapshotSchema = z.object({
  entryId: id.optional(),
  revision: z.number(),
  settings: settingsSchema.nullable(),
  agents: z.array(agent),
  hosts: z
    .array(
      z.object({
        id,
        name: z.string(),
        url: z.string(),
        connected: z.boolean(),
        lastSeen: z.number().optional(),
        error: z.string().optional(),
      }),
    )
    .optional(),
});
export const viewSchema = z.object({
  snapshot: snapshotSchema.omit({ agents: true }),
  details: z.record(
    z.string(),
    detailSchema
      .extend({ queueProgress: queueProgressSchema })
      .transform((detail) => ({
        ...detail,
        messages: [] as Detail["messages"],
      })),
  ),
  users: z.array(human).optional(),
});
export function jsonValue<T>(value: T): JsonRepresentation<T> {
  return JSON.parse(JSON.stringify(value));
}

// Repository callers share this mapping while necessary HTTP reads remain available.
export function routeCall(
  path: string,
  body?: unknown,
): { member: Method; input: JsonValue } {
  const url = new URL(path, "http://grove.invalid");
  const project = url.searchParams.get("project") ?? "";
  const cursor = url.searchParams.get("cursor") ?? undefined;
  const threadId = url.searchParams.get("thread") ?? "";
  const simple: Record<string, [Method, unknown]> = {
    "/identity": ["identity", {}],
    "/projects": [
      "projects",
      { environment: url.searchParams.get("environment") ?? undefined },
    ],
    "/environments": ["environments", {}],
    "/history/projects": ["historyProjects", {}],
    "/models": ["models", {}],
    "/weekly": ["weekly", {}],
    "/agents": ["createOrc", { ...(body as object) }],
    "/history": [
      "history",
      { project, cursor, query: url.searchParams.get("query") ?? "" },
    ],
    "/history/session": ["historySession", { project, threadId }],
    "/history/resume": ["resumeHistory", { ...(body as object) }],
  };
  let route = simple[url.pathname];
  const match =
    /^\/agents\/([^/]+)(?:\/(messages|lookup|answers|skills|stop|title|close|close-status|abandon-close-candidate|settings|tree-fast))?$/.exec(
      url.pathname,
    );
  if (match) {
    const id = decodeURIComponent(match[1]);
    const members = {
      messages: "send",
      lookup: "lookup",
      answers: "answerBatch",
      skills: "skills",
      stop: "stop",
      title: "rename",
      settings: "updateSettings",
      "tree-fast": "updateTreeFast",
      close: "closeTree",
      "close-status": "closeStatus",
      "abandon-close-candidate": "abandonCloseCandidate",
    } as const;
    const member = match[2]
      ? members[match[2] as keyof typeof members]
      : "detail";
    const input = {
      ...(body as object),
      id,
    };
    route = [member, input];
  }
  if (!route) throw new Error("Action not found");
  return {
    member: route[0],
    input: jsonValue(inputs[route[0]].parse(route[1])) as JsonValue,
  };
}
