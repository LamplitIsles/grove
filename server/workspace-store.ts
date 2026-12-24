import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { and, eq, gt, inArray, ne, notInArray, sql } from "drizzle-orm";
import { fileURLToPath } from "node:url";
import type { SessionChange } from "../src/queue-contract";
import type { Question } from "../src/contracts";
import type { RuntimeAgent, RuntimeDelivery as Delivery } from "./runtime";
import * as s from "./schema";
import { threadIdentity } from "./backend";
import { parseFence } from "./submission-admission";
const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));
const sessionKeys = [
  "backend",
  "provider",
  "role",
  "ownerId",
  "threadId",
  "title",
  "token",
  "closed",
  "state",
  "project",
  "model",
  "effort",
  "serviceTier",
  "turnId",
  "turnEnded",
  "piMemberTerminalVerified",
  "followUpPaused",
  "stop",
  "closeRequest",
  "reviewTarget",
  "researchQuestion",
  "error",
  "execution",
  "treeFastError",
  "treeFast",
  "lastActivityAt",
] as const;
const configKeys = [
  "orcPromptSnapshot",
  "roleDivisionSnapshot",
  "autoReviewSnapshot",
  "reviewerSnapshot",
  "researcherSnapshot",
] as const;
const deliveryKeys = [
  "mode",
  "authorUserId",
  "admissionAt",
  "attemptId",
  "steerEvidence",
  "followUpEvidence",
  "images",
  "files",
  "answers",
  "turnId",
  "text",
  "status",
  "source",
  "reportingResearcherId",
  "researchQuestion",
  "reportingReviewerId",
  "reviewTarget",
  "reportingWorkerId",
  "questionIds",
  "error",
  "at",
] as const;
const questionKeys = [
  "itemId",
  "index",
  "title",
  "text",
  "options",
  "state",
  "answer",
  "at",
] as const;
function pick<T extends object, K extends keyof T>(
  v: T,
  keys: readonly K[],
): Pick<T, K> {
  return Object.fromEntries(
    keys.filter((k) => v[k] !== undefined).map((k) => [k, v[k]]),
  ) as Pick<T, K>;
}
function optional<T extends object>(
  v: T,
): { [K in keyof T]?: Exclude<T[K], null> } {
  return Object.fromEntries(
    Object.entries(v).filter(([, v]) => v !== null),
  ) as { [K in keyof T]?: Exclude<T[K], null> };
}
function sessionRow(a: RuntimeAgent) {
  return {
    id: a.id,
    backend: a.backend ?? "codex",
    ...pick(a, ["role", "title", "token", "closed", "state", "project"]),
    ownerId: a.ownerId ?? null,
    threadId: a.threadId ?? null,
    settings: pick(a, ["model", "effort", "serviceTier", "provider"]),
    recovery: pick(a, [
      "turnId",
      "turnEnded",
      "piMemberTerminalVerified",
      "stop",
      "closeRequest",
      "followUpPaused",
    ]),
    task: pick(a, ["reviewTarget", "researchQuestion"]),
    diagnostics: pick(a, ["error", "execution", "treeFastError"]),
    treeFast: a.treeFast ?? null,
    lastActivityAt: a.lastActivityAt ?? null,
  };
}
// Observe entities in place: local references and native callbacks keep the same
// identity. A mutation queues its row, never a whole-ledger diff or snapshot.
function observe<T extends object>(
  o: T,
  keys: readonly (keyof T)[],
  changed: () => void,
) {
  for (const k of keys) {
    let v = o[k];
    const nested = (value: unknown) => {
      if (value && typeof value === "object")
        for (const key of Object.keys(value)) {
          let child = (value as Record<string, unknown>)[key];
          Object.defineProperty(value, key, {
            configurable: true,
            enumerable: true,
            get: () => child,
            set: (next) => {
              if (child !== next) {
                child = next;
                changed();
              }
            },
          });
        }
    };
    nested(v);
    Object.defineProperty(o, k, {
      configurable: true,
      enumerable: v !== undefined,
      get: () => v,
      set: (next) => {
        if (v === next) return;
        v = next;
        nested(v);
        Object.defineProperty(o, k, { enumerable: next !== undefined });
        changed();
      },
    });
  }
}
function ledger<T>(
  rows: T[],
  added: (row: T) => void,
  removed: (row: T) => void,
) {
  Object.defineProperties(rows, {
    push: {
      configurable: true,
      value: (...items: T[]) => {
        items.forEach((item) => added(item));
        return Array.prototype.push.apply(rows, items);
      },
    },
    splice: {
      configurable: true,
      value: (start: number, count: number, ...items: T[]) => {
        const deleted = Array.prototype.splice.call(
          rows,
          start,
          count,
          ...items,
        ) as T[];
        deleted.forEach(removed);
        items.forEach((item) => added(item));
        return deleted;
      },
    },
  });
}
export class WorkspaceStore {
  readonly sqlite: Database;
  readonly db: ReturnType<typeof drizzle>;
  readonly windows = new Set<RuntimeAgent>();
  private sessions = new Map<string, RuntimeAgent>();
  private configs = new Map<string, RuntimeAgent>();
  private deliveries = new Map<
    string,
    { a: RuntimeAgent; d: Delivery; position: number }
  >();
  private questions = new Map<
    string,
    { a: RuntimeAgent; q: Question; position: number }
  >();
  private deleted = new Map<string, { sessionId: string; id: string }>();
  private fences = new Map<
    string,
    {
      sessionId: string;
      operationId: string;
      envelopeHash: string;
      expected: string | undefined;
    }
  >();
  private tracked = new WeakSet<RuntimeAgent>();
  private positions = new WeakMap<object, number>();
  constructor(path: string) {
    this.sqlite = new Database(path);
    this.db = drizzle(this.sqlite);
    try {
      this.sqlite.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON");
      const files = readMigrationFiles({ migrationsFolder });
      if (
        this.sqlite
          .query(
            "SELECT name FROM sqlite_master WHERE name='__drizzle_migrations'",
          )
          .get()
      ) {
        const applied = this.sqlite
          .query("SELECT hash,created_at FROM __drizzle_migrations")
          .all() as { hash: string; created_at: number }[];
        if (
          applied.some(
            (row) =>
              !files.some(
                (f) => f.hash === row.hash && f.folderMillis === row.created_at,
              ),
          )
        )
          throw new Error("Workspace has unknown migrations; refusing startup");
      }
      // Drizzle owns the transaction including legacy SQL conversion and log insert.
      migrate(this.db, { migrationsFolder });
      this.db
        .insert(s.queueStream)
        .values({ id: 1, generation: crypto.randomUUID() })
        .onConflictDoNothing()
        .run();
    } catch (error) {
      this.sqlite.close();
      throw error;
    }
  }
  user(id: string) {
    return this.db
      .select({
        id: s.authUsers.id,
        name: s.authUsers.name,
        color: s.authUsers.color,
      })
      .from(s.authUsers)
      .where(eq(s.authUsers.id, id))
      .get();
  }
  participants(rootSessionId: string) {
    return this.db
      .select({
        user: {
          id: s.authUsers.id,
          name: s.authUsers.name,
          color: s.authUsers.color,
        },
        lastSpokeAt: s.treeUserActivity.lastSpokeAt,
      })
      .from(s.treeUserActivity)
      .innerJoin(s.authUsers, eq(s.authUsers.id, s.treeUserActivity.userId))
      .where(eq(s.treeUserActivity.rootSessionId, rootSessionId))
      .all();
  }
  historyProjects() {
    return this.db
      .select({ id: s.sessions.id, project: s.sessions.project })
      .from(s.sessions)
      .all();
  }
  openAgents() {
    return this.db
      .select()
      .from(s.sessions)
      .where(eq(s.sessions.closed, false))
      .all()
      .map((row) => this.hydrate(row));
  }
  byId(id: string) {
    const row = this.db
      .select()
      .from(s.sessions)
      .where(eq(s.sessions.id, id))
      .get();
    return row && this.hydrate(row);
  }
  byThread(id: string) {
    const row = this.db
      .select()
      .from(s.sessions)
      .where(
        and(
          eq(s.sessions.backend, threadIdentity(id).backend),
          eq(s.sessions.threadId, id),
        ),
      )
      .get();
    return row && this.hydrate(row);
  }
  private hydrate(row: typeof s.sessions.$inferSelect): RuntimeAgent {
    const id = row.id,
      associations = this.db
        .select()
        .from(s.deliveryQuestions)
        .where(eq(s.deliveryQuestions.sessionId, id))
        .orderBy(s.deliveryQuestions.position)
        .all();
    const grouped = new Map<string, typeof associations>();
    for (const q of associations) {
      const list = grouped.get(q.operationId) ?? [];
      list.push(q);
      grouped.set(q.operationId, list);
    }
    const config = this.db
      .select()
      .from(s.sessionConfig)
      .where(eq(s.sessionConfig.sessionId, id))
      .get();
    return {
      id,
      role: row.role,
      backend: row.backend,
      title: row.title,
      token: row.token,
      closed: row.closed,
      state: row.state,
      project: row.project,
      ...row.settings,
      ...optional(row.recovery),
      ...optional(row.task),
      ...optional(row.diagnostics),
      ...optional(config?.captured ?? {}),
      ...(row.ownerId === null ? {} : { ownerId: row.ownerId }),
      ...(row.threadId === null ? {} : { threadId: row.threadId }),
      ...(row.treeFast === null ? {} : { treeFast: row.treeFast }),
      ...(row.lastActivityAt === null
        ? {}
        : { lastActivityAt: row.lastActivityAt }),
      messages: [],
      deliveries: this.db
        .select()
        .from(s.deliveries)
        .where(eq(s.deliveries.sessionId, id))
        .orderBy(s.deliveries.position)
        .all()
        .map((d) => {
          const qs = grouped.get(d.operationId) ?? [],
            answers = qs
              .filter((q) => q.answer !== null)
              .map((q) => ({ questionId: q.questionId, answer: q.answer! }));
          const delivery = {
            id: d.operationId,
            text: d.text,
            source: d.source,
            status: d.status,
            ...(d.mode === "follow_up" ? { mode: d.mode } : {}),
            at: d.at,
            ...optional(d.report),
            ...optional({
              authorUserId: d.authorUserId,
              admissionAt: d.admissionAt,
              attemptId: d.attemptId,
              turnId: d.turnId,
              error: d.error,
              images: d.images,
              files: d.files,
            }),
            questionIds: qs.map((q) => q.questionId),
            ...(answers.length ? { answers } : {}),
          };
          if (d.authorUserId)
            Object.assign(delivery, { author: this.user(d.authorUserId) });
          this.positions.set(delivery, d.position);
          return delivery;
        }),
      questions: this.db
        .select()
        .from(s.questions)
        .where(eq(s.questions.sessionId, id))
        .orderBy(s.questions.position)
        .all()
        .map((q) => ({
          id: q.id,
          itemId: q.itemId,
          index: q.itemIndex,
          title: q.title,
          text: q.text,
          options: q.options,
          state: q.state,
          at: q.at,
          ...(q.answer === null ? {} : { answer: q.answer }),
        })),
    };
  }
  track(a: RuntimeAgent, fresh = false) {
    if (this.tracked.has(a)) return a;
    this.tracked.add(a);
    observe(a, sessionKeys, () => this.sessions.set(a.id, a));
    observe(a, configKeys, () => this.configs.set(a.id, a));
    let dp = a.deliveries.reduce(
        (n, d) => Math.max(n, (this.positions.get(d) ?? -1) + 1),
        a.deliveries.length,
      ),
      qp = a.questions.length;
    const positions = new WeakMap<Delivery, number>();
    const td = (d: Delivery, position = dp++) => {
      const key = JSON.stringify([a.id, d.id]);
      if (!positions.has(d)) {
        positions.set(d, position);
        this.positions.set(d, position);
        observe(d, deliveryKeys, () =>
          this.deliveries.set(key, { a, d, position: positions.get(d)! }),
        );
      }
      this.deleted.delete(key);
      this.deliveries.set(key, { a, d, position: positions.get(d)! });
    };
    const tq = (q: Question, position = qp++) => {
      const key = JSON.stringify([a.id, q.id]);
      observe(q, questionKeys, () =>
        this.questions.set(key, { a, q, position }),
      );
      this.questions.set(key, { a, q, position });
    };
    a.deliveries.forEach((d, i) => td(d, this.positions.get(d) ?? i));
    a.questions.forEach((q, i) => tq(q, i));
    ledger(a.deliveries, td, (d) => {
      const key = JSON.stringify([a.id, d.id]);
      this.deliveries.delete(key);
      this.deleted.set(key, { sessionId: a.id, id: d.id });
    });
    ledger(a.questions, tq, () => {
      throw new Error("Questions cannot be removed");
    });
    let messages = a.messages;
    const watch = () =>
      ledger(
        messages,
        () => this.windows.add(a),
        () => this.windows.add(a),
      );
    watch();
    Object.defineProperty(a, "messages", {
      enumerable: true,
      configurable: true,
      get: () => messages,
      set: (next) => {
        messages = next;
        watch();
        this.windows.add(a);
      },
    });
    if (fresh) {
      this.sessions.set(a.id, a);
      this.configs.set(a.id, a);
    } else {
      for (const d of a.deliveries)
        this.deliveries.delete(JSON.stringify([a.id, d.id]));
      for (const q of a.questions)
        this.questions.delete(JSON.stringify([a.id, q.id]));
    }
    return a;
  }
  queuePosition(d: Delivery) {
    const position = this.positions.get(d);
    if (position === undefined) throw new Error("Queue position unavailable");
    return position;
  }
  timelineChanges() {
    return {
      sessions: [...this.sessions.values()],
      deliveries: [...this.deliveries.values()],
      questions: [...this.questions.values()],
      windows: new Set(this.windows),
      fenceSessions: [...this.fences.values()].map((f) => f.sessionId),
    };
  }
  queueDirtySessions() {
    return new Set([
      ...this.sessions.keys(),
      ...[...this.deliveries.values()].map(({ a }) => a.id),
      ...[...this.deleted.values()].map(({ sessionId }) => sessionId),
    ]);
  }
  queueProgress() {
    return {
      generation: this.db
        .select()
        .from(s.queueStream)
        .where(eq(s.queueStream.id, 1))
        .get()!.generation,
      head: this.db
        .select({
          value: sql<number>`coalesce(max(${s.queueEvents.sequence}), 0)`,
        })
        .from(s.queueEvents)
        .get()!.value,
    };
  }
  // Inspect sizes before decoding the JSON. A single large event must still
  // advance the reader, but never combine it with another large payload.
  syncPage(after: number, sessionId?: string) {
    const where = and(
      gt(s.queueEvents.sequence, after),
      sessionId ? eq(s.queueEvents.sessionId, sessionId) : undefined,
    );
    const sizes = this.db
      .select({
        bytes: sql<number>`length(cast(${s.queueEvents.change} as blob))`,
      })
      .from(s.queueEvents)
      .where(where)
      .orderBy(s.queueEvents.sequence)
      .limit(100)
      .all();
    let total = 0,
      count = 0;
    for (const { bytes } of sizes) {
      total += bytes;
      if (count && total > 1024 * 1024) break;
      count++;
    }
    return this.queueEventsAfter(after, count, sessionId);
  }
  queueEventsAfter(after: number, limit: number, sessionId?: string) {
    return this.db
      .select()
      .from(s.queueEvents)
      .where(
        and(
          gt(s.queueEvents.sequence, after),
          sessionId ? eq(s.queueEvents.sessionId, sessionId) : undefined,
        ),
      )
      .orderBy(s.queueEvents.sequence)
      .limit(limit)
      .all();
  }
  // Sessions can disappear while the instance is offline. Keep their payloads
  // in SQLite while identifying replicas that still need explicit resets.
  retiredProjectionIds() {
    const open = this.db
      .select({ id: s.sessions.id })
      .from(s.sessions)
      .where(eq(s.sessions.closed, false));
    return this.db
      .selectDistinct({ id: s.queueEvents.sessionId })
      .from(s.queueEvents)
      .where(
        and(
          notInArray(s.queueEvents.sessionId, open),
          sql`(json_type(${s.queueEvents.change}, '$.session') = 'object' OR json_type(${s.queueEvents.change}, '$.timeline') = 'object')`,
        ),
      )
      .all()
      .map((row) => row.id);
  }
  *queueEventsFor(sessionIds: string[]) {
    for (const sessionId of sessionIds) {
      let after = 0;
      for (;;) {
        const rows = this.syncPage(after, sessionId);
        if (!rows.length) break;
        yield* rows;
        after = rows.at(-1)!.sequence;
      }
    }
  }
  flush(
    queueChanges: { sessionId: string; change: s.QueueChange }[] = [],
    resets: string[] = [],
    summaries?: () => { sessionId: string; change: SessionChange }[],
  ) {
    if (
      !this.sessions.size &&
      !this.configs.size &&
      !this.deliveries.size &&
      !this.questions.size &&
      !this.deleted.size &&
      !this.fences.size &&
      !queueChanges.length &&
      !summaries &&
      !resets.length
    )
      return;
    this.db.transaction((tx) => {
      for (const sessionId of resets) {
        // Keep every issued sequence valid while removing all retired bodies.
        const change = { timeline: null };
        tx.update(s.queueEvents)
          .set({ change })
          .where(
            and(
              eq(s.queueEvents.sessionId, sessionId),
              sql`json_type(${s.queueEvents.change}, '$.timeline') = 'object'`,
            ),
          )
          .run();
        tx.insert(s.queueEvents).values({ sessionId, change }).run();
      }
      if (queueChanges.length)
        tx.insert(s.queueEvents).values(queueChanges).run();
      for (const a of this.sessions.values()) {
        const row = sessionRow(a);
        tx.insert(s.sessions)
          .values(row)
          .onConflictDoUpdate({ target: s.sessions.id, set: row })
          .run();
      }
      for (const a of this.configs.values()) {
        const row = { sessionId: a.id, captured: pick(a, configKeys) };
        tx.insert(s.sessionConfig)
          .values(row)
          .onConflictDoUpdate({ target: s.sessionConfig.sessionId, set: row })
          .run();
      }
      for (const fence of this.fences.values()) {
        if (fence.expected === undefined) {
          tx.insert(s.submissionFences)
            .values({
              sessionId: fence.sessionId,
              operationId: fence.operationId,
              envelopeHash: fence.envelopeHash,
            })
            .run();
        } else {
          const changed = tx
            .update(s.submissionFences)
            .set({ envelopeHash: fence.envelopeHash })
            .where(
              and(
                eq(s.submissionFences.sessionId, fence.sessionId),
                eq(s.submissionFences.operationId, fence.operationId),
                eq(s.submissionFences.envelopeHash, fence.expected),
              ),
            )
            .returning({ operationId: s.submissionFences.operationId })
            .get();
          if (!changed)
            throw new Error("Submission reservation changed; outcome unknown");
        }
      }
      for (const { a, q, position } of this.questions.values()) {
        const row = {
          sessionId: a.id,
          id: q.id,
          position,
          itemId: q.itemId,
          itemIndex: q.index,
          title: q.title,
          text: q.text,
          options: q.options,
          state: q.state,
          answer: q.answer ?? null,
          at: q.at,
        };
        tx.insert(s.questions)
          .values(row)
          .onConflictDoUpdate({
            target: [s.questions.sessionId, s.questions.id],
            set: row,
          })
          .run();
      }
      for (const { a, d, position } of this.deliveries.values()) {
        const row = {
          sessionId: a.id,
          operationId: d.id,
          position,
          ...pick(d, ["text", "source", "status", "at"]),
          mode: d.mode ?? "direct",
          authorUserId: d.authorUserId ?? null,
          admissionAt: d.admissionAt ?? null,
          attemptId: d.attemptId ?? null,
          turnId: d.turnId ?? null,
          error: d.error ?? null,
          images: d.images ?? null,
          files: d.files ?? null,
          report: pick(d, [
            "reportingWorkerId",
            "reportingReviewerId",
            "reportingResearcherId",
            "reviewTarget",
            "researchQuestion",
            "steerEvidence",
            "followUpEvidence",
          ]),
        };
        tx.insert(s.deliveries)
          .values(row)
          .onConflictDoUpdate({
            target: [s.deliveries.sessionId, s.deliveries.operationId],
            set: row,
          })
          .run();
        if (d.status === "sent" && d.authorUserId && d.admissionAt) {
          const rootSessionId = a.ownerId ?? a.id;
          tx.insert(s.treeUserActivity)
            .values({
              rootSessionId,
              userId: d.authorUserId,
              lastSpokeAt: d.admissionAt,
            })
            .onConflictDoUpdate({
              target: [
                s.treeUserActivity.rootSessionId,
                s.treeUserActivity.userId,
              ],
              set: {
                lastSpokeAt: sql`max(${s.treeUserActivity.lastSpokeAt}, excluded.last_spoke_at)`,
              },
            })
            .run();
        }
        // Immutable associations insert once; status confirmation never rewrites them.
        for (const [i, questionId] of d.questionIds.entries())
          tx.insert(s.deliveryQuestions)
            .values({
              sessionId: a.id,
              operationId: d.id,
              questionId,
              position: i,
              answer:
                d.answers?.find((v) => v.questionId === questionId)?.answer ??
                null,
            })
            .onConflictDoNothing()
            .run();
      }
      for (const d of this.deleted.values())
        tx.delete(s.deliveries)
          .where(
            and(
              eq(s.deliveries.sessionId, d.sessionId),
              eq(s.deliveries.operationId, d.id),
            ),
          )
          .run();
      // Read participants on this connection after updating tree activity.
      for (const { sessionId, change } of summaries?.() ?? []) {
        if (!change.session)
          tx.update(s.queueEvents)
            .set({ change })
            .where(
              and(
                eq(s.queueEvents.sessionId, sessionId),
                sql`json_type(${s.queueEvents.change}, '$.session') = 'object'`,
              ),
            )
            .run();
        tx.insert(s.queueEvents).values({ sessionId, change }).run();
      }
    });
    this.sessions.clear();
    this.configs.clear();
    this.questions.clear();
    this.deliveries.clear();
    this.deleted.clear();
    this.fences.clear();
  }
  submissionFence(sessionId: string, operationId: string) {
    return this.db
      .select({ value: s.submissionFences.envelopeHash })
      .from(s.submissionFences)
      .where(
        and(
          eq(s.submissionFences.sessionId, sessionId),
          eq(s.submissionFences.operationId, operationId),
        ),
      )
      .get()?.value;
  }
  attachmentDelivery(sessionId: string, operationId: string) {
    return this.db
      .select({
        authorUserId: s.deliveries.authorUserId,
        status: s.deliveries.status,
        images: s.deliveries.images,
        files: s.deliveries.files,
      })
      .from(s.deliveries)
      .where(
        and(
          eq(s.deliveries.sessionId, sessionId),
          eq(s.deliveries.operationId, operationId),
        ),
      )
      .get();
  }
  submissionFencesFor(sessionId: string, operationIds: string[]) {
    const rows: { operationId: string; value: string }[] = [];
    for (let offset = 0; offset < operationIds.length; offset += 400) {
      rows.push(
        ...this.db
          .select({
            operationId: s.submissionFences.operationId,
            value: s.submissionFences.envelopeHash,
          })
          .from(s.submissionFences)
          .where(
            and(
              eq(s.submissionFences.sessionId, sessionId),
              inArray(
                s.submissionFences.operationId,
                operationIds.slice(offset, offset + 400),
              ),
            ),
          )
          .all(),
      );
    }
    return rows;
  }
  inspectRetryEdge(
    sessionId: string,
    operationId: string,
    owner: string,
    hash: string,
  ) {
    return this.db.transaction((tx) => {
      const read = (id: string) =>
        tx
          .select({ value: s.submissionFences.envelopeHash })
          .from(s.submissionFences)
          .where(
            and(
              eq(s.submissionFences.sessionId, sessionId),
              eq(s.submissionFences.operationId, id),
            ),
          )
          .get()?.value;
      const rawParent = read(operationId);
      if (!rawParent) return null;
      let parent: ReturnType<typeof parseFence>;
      try {
        parent = parseFence(rawParent);
      } catch {
        return null;
      }
      if (
        parent.state !== "superseded" ||
        parent.owner !== owner ||
        parent.hash !== hash ||
        !parent.successor ||
        parent.successor === operationId ||
        parent.retryOf === parent.successor
      )
        return null;
      const rawChild = read(parent.successor);
      if (!rawChild) return null;
      let child: ReturnType<typeof parseFence>;
      try {
        child = parseFence(rawChild);
      } catch {
        return null;
      }
      if (
        child.owner !== owner ||
        child.retryOf !== operationId ||
        (child.state === "superseded" &&
          (child.successor === operationId ||
            child.successor === parent.successor))
      )
        return null;
      return parent.successor;
    });
  }
  createSubmissionReservation(
    sessionId: string,
    operationId: string,
    envelopeHash: string,
  ) {
    this.db
      .insert(s.submissionFences)
      .values({ sessionId, operationId, envelopeHash })
      .run();
  }
  createRetryReservation(
    sessionId: string,
    originalId: string,
    expected: string | undefined,
    superseded: string,
    successorId: string,
    reservation: string,
  ) {
    this.db.transaction((tx) => {
      if (expected === undefined) {
        tx.insert(s.submissionFences)
          .values({
            sessionId,
            operationId: originalId,
            envelopeHash: superseded,
          })
          .run();
      } else {
        const changed = tx
          .update(s.submissionFences)
          .set({ envelopeHash: superseded })
          .where(
            and(
              eq(s.submissionFences.sessionId, sessionId),
              eq(s.submissionFences.operationId, originalId),
              eq(s.submissionFences.envelopeHash, expected),
            ),
          )
          .returning({ operationId: s.submissionFences.operationId })
          .get();
        if (!changed)
          throw new Error("Original submission changed; outcome unknown");
      }
      tx.insert(s.submissionFences)
        .values({
          sessionId,
          operationId: successorId,
          envelopeHash: reservation,
        })
        .run();
    });
  }
  closeSubmissionReservation(
    sessionId: string,
    operationId: string,
    expected: string,
    envelopeHash: string,
  ) {
    return (
      this.db
        .update(s.submissionFences)
        .set({ envelopeHash })
        .where(
          and(
            eq(s.submissionFences.sessionId, sessionId),
            eq(s.submissionFences.operationId, operationId),
            eq(s.submissionFences.envelopeHash, expected),
          ),
        )
        .returning({ operationId: s.submissionFences.operationId })
        .get() !== undefined
    );
  }
  queueSubmissionFence(
    sessionId: string,
    operationId: string,
    envelopeHash: string,
    expected: string | undefined,
  ) {
    this.fences.set(JSON.stringify([sessionId, operationId]), {
      sessionId,
      operationId,
      envelopeHash,
      expected,
    });
  }
  hasOperationElsewhere(id: string, operation: string) {
    return !!this.db
      .select({ id: s.deliveries.operationId })
      .from(s.deliveries)
      .where(
        and(
          eq(s.deliveries.operationId, operation),
          ne(s.deliveries.sessionId, id),
        ),
      )
      .limit(1)
      .get();
  }
  private readonly closing = new AbortController();
  readonly closed = this.closing.signal;
  close() {
    this.closing.abort();
    this.windows.clear();
    this.sessions.clear();
    this.configs.clear();
    this.deliveries.clear();
    this.questions.clear();
    this.deleted.clear();
    this.fences.clear();
    this.sqlite.close();
  }
}
