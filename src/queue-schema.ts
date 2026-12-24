import { Events, makeSchema, Schema, State } from "@livestore/livestore";
import { queueChangeSchema, sessionChangeSchema } from "./queue-contract";
import { timelineChangeSchema } from "./timeline-contract";

const eventArgs = Schema.Struct({
  sequence: Schema.Int,
  sessionId: Schema.String,
  change: Schema.Json,
});
const changed = Events.synced({ name: "v1.QueueChanged", schema: eventArgs });
const timelineChanged = Events.synced({
  name: "v1.TimelineChanged",
  schema: eventArgs,
});
const sessionChanged = Events.synced({
  name: "v1.SessionChanged",
  schema: eventArgs,
});
const sqlite = State.SQLite;
export const openSessions = sqlite.table({
  name: "open_sessions",
  columns: {
    sessionId: sqlite.text({ primaryKey: true }),
    position: sqlite.integer(),
    summary: sqlite.text(),
  },
});
export const entries = sqlite.table({
  name: "queue_items",
  columns: {
    key: sqlite.text({ primaryKey: true }),
    sessionId: sqlite.text(),
    position: sqlite.integer(),
    item: sqlite.text(),
  },
  indexes: [{ name: "queue_order", columns: ["sessionId", "position"] }],
});
export const sessions = sqlite.table({
  name: "queue_sessions",
  columns: {
    sessionId: sqlite.text({ primaryKey: true }),
    paused: sqlite.boolean(),
    canContinue: sqlite.boolean(),
    sequence: sqlite.integer(),
  },
});
export const timelineItems = sqlite.table({
  name: "timeline_items",
  columns: {
    key: sqlite.text({ primaryKey: true }),
    sessionId: sqlite.text(),
    position: sqlite.integer(),
    message: sqlite.text(),
  },
  indexes: [{ name: "timeline_order", columns: ["sessionId", "position"] }],
});
export const timelineQuestions = sqlite.table({
  name: "timeline_questions",
  columns: {
    key: sqlite.text({ primaryKey: true }),
    sessionId: sqlite.text(),
    question: sqlite.text(),
  },
  indexes: [{ name: "timeline_questions_session", columns: ["sessionId"] }],
});
export const timelines = sqlite.table({
  name: "timelines",
  columns: {
    sessionId: sqlite.text({ primaryKey: true }),
    threadId: sqlite.text({ nullable: true }),
    status: sqlite.text(),
    sequence: sqlite.integer(),
  },
});
export const progress = sqlite.table({
  name: "sync_progress",
  columns: {
    id: sqlite.integer({ primaryKey: true }),
    sequence: sqlite.integer(),
  },
});
const advance = (sequence: number) =>
  progress.insert({ id: 1, sequence }).onConflict("id", "replace");
const events = { changed, timelineChanged, sessionChanged };
export const queueSchema = makeSchema({
  events,
  state: sqlite.makeState({
    tables: {
      openSessions,
      entries,
      sessions,
      timelineItems,
      timelineQuestions,
      timelines,
      progress,
    },
    materializers: sqlite.materializers(events, {
      "v1.SessionChanged": ({ sequence, sessionId, change }) => {
        const { session } = sessionChangeSchema.parse(change);
        if (!session)
          return [
            openSessions.delete().where({ sessionId }),
            advance(sequence),
          ];
        const { position, ...summary } = session;
        if (summary.id !== sessionId)
          throw new Error("Session identity mismatch");
        return [
          openSessions
            .insert({ sessionId, position, summary: JSON.stringify(summary) })
            .onConflict("sessionId", "replace"),
          advance(sequence),
        ];
      },
      "v1.TimelineChanged": ({ sequence, sessionId, change }) => {
        const { timeline } = timelineChangeSchema.parse(change);
        if (!timeline)
          return [
            timelineItems.delete().where({ sessionId }),
            timelineQuestions.delete().where({ sessionId }),
            timelines.delete().where({ sessionId }),
            advance(sequence),
          ];
        const key = (id: string) => JSON.stringify([sessionId, id]);
        return [
          ...timeline.remove.map((id) =>
            timelineItems.delete().where({ key: key(id) }),
          ),
          ...timeline.upsert.map(({ position, item }) =>
            timelineItems
              .insert({
                key: key(item.id),
                sessionId,
                position,
                message: JSON.stringify(item),
              })
              .onConflict("key", "replace"),
          ),
          ...(timeline.questions ?? []).map((q) =>
            timelineQuestions
              .insert({
                key: key(q.id),
                sessionId,
                question: JSON.stringify(q),
              })
              .onConflict("key", "replace"),
          ),
          timelines
            .insert({
              sessionId,
              threadId: timeline.threadId,
              status: timeline.status,
              sequence,
            })
            .onConflict("sessionId", "replace"),
          advance(sequence),
        ];
      },
      "v1.QueueChanged": ({ sequence, sessionId, change }) => {
        const { paused, canContinue, upsert, remove } =
          queueChangeSchema.parse(change);
        const key = (id: string) => JSON.stringify([sessionId, id]);
        return [
          advance(sequence),
          sessions
            .insert({ sessionId, paused, canContinue, sequence })
            .onConflict("sessionId", "replace"),
          ...remove.map((id) => entries.delete().where({ key: key(id) })),
          ...upsert.map(({ position, item }) =>
            entries
              .insert({
                key: key(item.id),
                sessionId,
                position,
                item: JSON.stringify(item),
              })
              .onConflict("key", "replace"),
          ),
        ];
      },
    }),
  }),
});
