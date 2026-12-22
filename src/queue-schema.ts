import { Events, makeSchema, Schema, State } from "@livestore/livestore";
import { queueSyncPageSchema } from "./queue-contract";

const changed = Events.synced({
  name: "v1.QueueChanged",
  schema: Schema.Struct({
    sequence: Schema.Int,
    sessionId: Schema.String,
    change: Schema.Json,
  }),
});
const sqlite = State.SQLite;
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
const events = { changed };
export const queueSchema = makeSchema({
  events,
  state: sqlite.makeState({
    tables: { entries, sessions },
    materializers: sqlite.materializers(events, {
      "v1.QueueChanged": ({ sequence, sessionId, change }) => {
        const { paused, canContinue, upsert, remove } =
          queueSyncPageSchema.shape.events.element.shape.change.parse(change);
        const key = (id: string) => JSON.stringify([sessionId, id]);
        return [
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
