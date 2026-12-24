import type { SessionChange } from "../src/queue-contract";
import type { Workspace } from "./workspace";
import type { TimelineChange } from "../src/timeline-contract";

type Patch = NonNullable<TimelineChange["timeline"]>;
export function timelineView(app: Workspace, id: string) {
  const rows = new Map<string, Patch["upsert"][number]>();
  const questions = new Map<string, NonNullable<Patch["questions"]>[number]>();
  let status: Patch["status"] | undefined;
  for (const { change } of app.store.queueEventsFor([id])) {
    if (!("timeline" in change)) continue;
    const t = change.timeline;
    status = t?.status;
    if (!t) {
      rows.clear();
      questions.clear();
      continue;
    }
    for (const item of t.remove) rows.delete(item);
    for (const row of t.upsert) rows.set(row.item.id, row);
    for (const q of t.questions ?? []) questions.set(q.id, q);
  }
  const ordered = [...rows.values()].sort((a, b) => a.position - b.position);
  return {
    status,
    questions: [...questions.values()],
    messages: ordered.map((r) => r.item),
    positions: ordered.map((r) => r.position),
  };
}
export async function untilTimeline(check: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await Bun.sleep(5);
  }
  throw Error("Timeline did not converge");
}

export function sessionView(app: Workspace, id: string, through = Infinity) {
  let session: SessionChange["session"] = null;
  for (const { sequence, change } of app.store.queueEventsFor([id])) {
    if (sequence > through) break;
    if ("session" in change) session = change.session;
  }
  return session;
}
