import { createHash } from "node:crypto";
import type { Delivery, Message, Question } from "../src/contracts";
import { detailSchema, messageSchema } from "../src/chord-contract";
import type { TimelineChange } from "../src/timeline-contract";
import type { RuntimeAgent, Runtime } from "./runtime";
import type { WorkspaceStore } from "./workspace-store";
import { queueEvents } from "./schema";
import { associate, questionEntry, PAGE_BYTES } from "./conversation-reading";
import { browserMessages } from "./browser-presentation";

type Patch = NonNullable<TimelineChange["timeline"]>;
type Row = Patch["upsert"][number];
const fingerprint = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("base64");
// Reserve a gap below each live row for preceding native items. Longer
// backfills continue toward negative positions without shifting the suffix.
const stride = 65536;

// A visible attachment is a reference to one native item, never a path or
// entry locator. Already admitted Grove uploads keep their original IDs.
export function nativeImageRefs(
  sessionId: string | undefined,
  threadId: string | undefined,
  item: Message,
): Message {
  if (!item.images?.length || item.delivery?.images?.length) return item;
  return {
    ...item,
    images: item.images.map((image) => ({
      id: createHash("sha256")
        .update(JSON.stringify([sessionId, threadId, item.id, image.id]))
        .digest("hex"),
      name: "Native message image",
      width: 1,
      height: 1,
      bytes: 0,
      mediaType: "image/png",
    })),
  };
}

// The event log owns the bodies. Only retain identity, position and comparison
// metadata between reads. A native page always wins over notification order.
class Projection {
  status?: Patch["status"];
  high = 0;
  items = new Map<
    string,
    {
      position: number;
      hash: string;
      kind?: Message["kind"];
      at: number;
      provisional?: boolean;
      imageIds?: string[];
    }
  >();
  questions = new Map<string, string>();
  imageItems = new Map<string, string>();
  nativeClients = new Set<string>();
  constructor(readonly threadId: string | null) {}
  private forget(id: string) {
    for (const image of this.items.get(id)?.imageIds ?? [])
      this.imageItems.delete(image);
    this.items.delete(id);
  }
  apply(patch: Patch) {
    this.status = patch.status;
    for (const id of patch.remove) this.forget(id);
    for (const { item, position } of patch.upsert) {
      this.forget(item.id);
      const imageIds = item.delivery?.images?.length
        ? undefined
        : item.images?.map((i) => i.id);
      for (const id of imageIds ?? []) this.imageItems.set(id, item.id);
      this.high = Math.max(this.high, position);
      this.items.set(item.id, {
        position,
        hash: fingerprint(item),
        imageIds,
        kind: item.kind,
        at: item.at,
        provisional: item.provisional,
      });
      if (item.role === "user" && item.clientId && !item.provisional)
        this.nativeClients.add(item.clientId);
    }
    for (const q of patch.questions ?? [])
      this.questions.set(q.id, fingerprint(q));
  }
}

type Scan = {
  cursor?: string;
  seen: Set<string>;
  cursors: Set<string>;
  before?: number;
  latest?: string;
};
class Job {
  scan?: Scan;
  anchor?: string;
  refresh = true;
  initial = true;
  missing = new Set<string>();
  gapTimer?: ReturnType<typeof setTimeout>;
  delay = 500;
  track(d: Delivery) {
    if (
      d.status === "sent" &&
      (d.source === "user" ||
        d.source === "question" ||
        this.agent.role !== "orc") &&
      !this.projection.nativeClients.has(d.id)
    )
      this.missing.add(d.id);
    else this.missing.delete(d.id);
  }
  retry?: ReturnType<typeof setTimeout>;
  constructor(
    readonly agent: RuntimeAgent,
    readonly projection: Projection,
  ) {}
}

export class Timeline {
  private projections = new Map<string, Projection>();
  private jobs = new Map<string, Job>();
  private pending = new Set<Job>();
  private selections = new Map<symbol, string>();
  private started = false;
  private running = false;
  private timer?: ReturnType<typeof setTimeout>;
  private listeners = new Set<() => void>();
  constructor(
    private store: WorkspaceStore,
    private runtime: Runtime,
    private body: (a: RuntimeAgent, id: string) => string | undefined,
    private confirm: (a: RuntimeAgent, messages: Message[]) => void,
  ) {}
  subscribe(wake: () => void) {
    this.listeners.add(wake);
    return () => this.listeners.delete(wake);
  }
  replay(id: string, patch: TimelineChange["timeline"]) {
    if (!patch) {
      this.projections.delete(id);
      return;
    }
    const p = this.projections.get(id) ?? new Projection(patch.threadId);
    p.apply(patch);
    this.projections.set(id, p);
  }
  imageItem(a: RuntimeAgent, id: string) {
    const p = this.projections.get(a.id);
    if (p && p.threadId === a.threadId && !a.closed)
      return p.imageItems.get(id);
  }
  nativeImage(a: RuntimeAgent, item: Message, id: string) {
    const index = this.visible(a, item)?.images?.findIndex((i) => i.id === id);
    return index === undefined ? undefined : item.images?.[index];
  }
  resets(agents: RuntimeAgent[]) {
    return agents
      .filter((a) => {
        const p = this.projections.get(a.id);
        return p && (a.closed || p.threadId !== (a.threadId ?? null));
      })
      .map((a) => a.id);
  }
  start(agents: RuntimeAgent[]) {
    if (this.started) return;
    this.started = true;
    for (const a of agents) this.add(a);
  }
  select(id: string) {
    const token = Symbol();
    this.selections.set(token, id);
    const job = this.jobs.get(id);
    if (job && this.current(job)) {
      // Explicit retry also repairs missed question changes while a native
      // page is in flight. The same fingerprints suppress unchanged records.
      try {
        if (!job.initial)
          this.write(
            job,
            job.projection.status ?? "loading",
            [],
            job.agent.questions,
          );
        if (!job.scan) this.refresh(job.agent);
      } catch {
        this.failed(job);
      }
    }
    return () => {
      this.selections.delete(token);
      const job = this.jobs.get(id);
      if (job && !this.selected(job)) this.stopGap(job);
    };
  }
  private selected(job: Job) {
    return [...this.selections.values()].includes(job.agent.id);
  }
  private stopGap(job: Job) {
    clearTimeout(job.gapTimer);
    job.gapTimer = undefined;
    job.delay = 500;
  }
  // An accepted operation can precede both the notification and the native
  // history row. A provisional row never settles that gap.
  private checkGap(job: Job) {
    if (!job.missing.size || !this.selected(job)) return this.stopGap(job);
    if (job.gapTimer || job.scan || job.retry || !job.projection.threadId)
      return;
    job.gapTimer = setTimeout(() => {
      job.gapTimer = undefined;
      if (this.current(job) && this.selected(job) && job.missing.size)
        this.refresh(job.agent);
    }, job.delay);
    job.delay = Math.min(job.delay * 2, 15000);
  }
  private add(a: RuntimeAgent) {
    const p = this.projections.get(a.id) ?? new Projection(a.threadId ?? null);
    this.projections.set(a.id, p);
    const job = new Job(a, p);
    for (const d of a.deliveries) job.track(d);
    this.jobs.set(a.id, job);
    this.enqueue(job);
  }
  committed(
    changes: ReturnType<WorkspaceStore["timelineChanges"]>,
    resets: string[],
  ) {
    for (const id of resets) {
      const job = this.jobs.get(id);
      if (job) {
        clearTimeout(job.retry);
        this.stopGap(job);
        this.pending.delete(job);
        this.jobs.delete(id);
      }
      this.projections.delete(id);
    }
    if (!this.started) return;
    for (const a of changes.sessions)
      if (!a.closed && !this.jobs.has(a.id)) this.add(a);
    for (const { a, d } of changes.deliveries) {
      const job = this.jobs.get(a.id);
      if (job) {
        job.track(d);
        this.checkGap(job);
      }
    }
    const questions = new Map<RuntimeAgent, Question[]>();
    for (const { a, q } of changes.questions) {
      if (!questions.has(a)) questions.set(a, []);
      questions.get(a)!.push(q);
    }
    for (const a of new Set([...changes.windows, ...questions.keys()])) {
      const job = this.jobs.get(a.id);
      if (!job || !this.current(job)) continue;
      try {
        this.live(job, questions.get(a) ?? []);
      } catch {
        this.failed(job);
      }
    }
  }
  refresh(a: RuntimeAgent) {
    const job = this.jobs.get(a.id);
    if (!job) return;
    job.refresh = true;
    clearTimeout(job.retry);
    job.retry = undefined;
    this.enqueue(job);
  }
  private current(job: Job) {
    const a = job.agent;
    return (
      this.jobs.get(a.id) === job &&
      !a.closed &&
      job.projection.threadId === (a.threadId ?? null)
    );
  }
  private enqueue(job: Job) {
    this.pending.add(job);
    if (this.running || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.run();
    }, 0);
  }
  private async run() {
    const id = [...this.selections.values()].at(-1);
    const selected = id && this.jobs.get(id);
    const job =
      selected && this.pending.has(selected)
        ? selected
        : this.pending.values().next().value;
    if (!job) return;
    this.pending.delete(job);
    this.running = true;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      if (this.current(job))
        await Promise.race([
          this.page(job),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () => reject(Error("Timeline read timeout")),
              15000,
            );
          }),
        ]);
    } catch {
      if (this.current(job)) this.failed(job);
    } finally {
      clearTimeout(timeout);
      this.running = false;
      const next = this.pending.values().next().value;
      if (next) this.enqueue(next);
    }
  }
  private failed(job: Job) {
    job.scan = undefined;
    this.stopGap(job);
    job.anchor = undefined;
    job.initial = true;
    this.pending.delete(job);
    try {
      this.write(job, "error", [], []);
    } catch {
      /* Retry from committed identities even if SQLite refused publication. */
    }
    clearTimeout(job.retry);
    job.retry = setTimeout(() => this.refresh(job.agent), 15000);
  }
  private write(
    job: Job,
    status: Patch["status"],
    upsert: Row[],
    questions: Question[],
  ) {
    const p = job.projection;
    const patch: Patch = {
      threadId: p.threadId,
      status,
      upsert: [],
      remove: [],
    };
    let bytes = 0;
    const flush = (state: Patch["status"]) => {
      if (
        !patch.remove.length &&
        !patch.upsert.length &&
        !patch.questions?.length &&
        p.status === state
      )
        return;
      patch.status = state;
      this.store.db
        .insert(queueEvents)
        .values({ sessionId: job.agent.id, change: { timeline: patch } })
        .run();
      p.apply(patch);
      for (const { item } of patch.upsert)
        if (item.clientId && item.role === "user" && !item.provisional)
          job.missing.delete(item.clientId);
      if (!job.missing.size) this.stopGap(job);
      patch.upsert = [];
      patch.remove = [];
      delete patch.questions;
      bytes = 0;
      for (const wake of this.listeners) wake();
    };
    const reserve = (item: unknown) => {
      const size = Buffer.byteLength(JSON.stringify(item));
      if (bytes && bytes + size > PAGE_BYTES - 2048)
        flush(p.status ?? "loading");
      bytes += size;
    };
    for (const q of questions) {
      const item = detailSchema.shape.questions.element.parse(q);
      if (p.questions.get(item.id) === fingerprint(item)) continue;
      reserve(item);
      (patch.questions ??= []).push(item);
    }
    for (const row of upsert) {
      const old = p.items.get(row.item.id);
      if (old?.position === row.position && old.hash === fingerprint(row.item))
        continue;
      reserve(row);
      // Keep replacement and retirement atomic even across byte cuts.
      const { clientId, id, provisional, role } = row.item;
      if (
        role === "user" &&
        !provisional &&
        clientId &&
        id !== clientId &&
        p.items.get(clientId)?.provisional
      )
        patch.remove.push(clientId);
      patch.upsert.push(row);
    }
    flush(status);
  }
  private visible(a: RuntimeAgent, m: Message) {
    const d = m.clientId
      ? a.deliveries.find((d) => d.id === m.clientId)
      : undefined;
    const item = questionEntry(
      associate({ ...m, delivery: undefined }, d ? [d] : []),
      a.questions,
    );
    if (a.role === "orc" && !browserMessages([item]).length) return;
    if (item.delivery && d) item.delivery.questionIds = d.questionIds;
    return nativeImageRefs(a.id, a.threadId, item);
  }
  // orderNativeItems has already sorted this subset by a real native page.
  // Reuse just its occupied slots so unrelated rows keep their positions.
  ordered(a: RuntimeAgent, native: ReadonlyMap<string, number>) {
    const job = this.jobs.get(a.id);
    if (!job || !this.current(job)) return;
    const ids = a.messages
      .map((m) => m.id)
      .filter((id) => native.has(id) && job.projection.items.has(id));
    const slots = ids
      .map((id) => job.projection.items.get(id)!.position)
      .sort((x, y) => x - y);
    try {
      this.live(job, [], new Map(ids.map((id, i) => [id, slots[i]])));
    } catch {
      this.failed(job);
    }
  }
  private live(
    job: Job,
    questions: Question[],
    order?: ReadonlyMap<string, number>,
  ) {
    const { agent: a, projection: p } = job;
    let high = p.high;
    const rows: Row[] = [];
    for (const m of a.messages) {
      const old = p.items.get(m.id);
      const corrected = order?.get(m.id);
      if (m.provisional && m.clientId && p.nativeClients.has(m.clientId))
        continue;
      if (old) {
        const moved = corrected !== undefined && corrected !== old.position;
        const classified =
          m.kind &&
          (!old.kind ||
            (a.backend === "pi" &&
              m.kind === "progress" &&
              old.kind !== "progress"));
        if (!moved && !classified && !(old.provisional && !m.provisional))
          continue;
      }
      const item = this.visible(a, m);
      if (!item) continue;
      if (item.bodyRef) {
        const text = this.body(a, item.id);
        if (text === undefined) {
          // Do not publish a partial permutation or an unreadable bodyRef.
          if (order) {
            this.refresh(a);
            return;
          }
          continue;
        }
        item.text = text;
        delete item.bodyRef;
      }
      const temp = item.clientId ? p.items.get(item.clientId) : undefined;
      rows.push({
        position:
          corrected ??
          old?.position ??
          (temp?.provisional ? temp.position : (high += stride)),
        item: messageSchema.parse(item),
      });
    }
    this.write(job, p.status ?? "loading", rows, questions);
  }
  private async page(job: Job) {
    const { agent: a, projection: p } = job;
    if (!job.scan) {
      job.refresh = false;
      job.scan = { seen: new Set(), cursors: new Set() };
      if (job.initial) {
        this.live(job, a.questions);
        job.initial = false;
      }
    }
    const scan = job.scan;
    const high = p.high;
    const page = p.threadId
      ? await this.runtime.historyMessages(p.threadId, scan.cursor)
      : { messages: [], nextCursor: null };
    if (!this.current(job) || job.scan !== scan) return;
    if (this.selected(job)) this.confirm(a, page.messages);
    const messages: Message[] = [];
    for (const m of page.messages) {
      const item = this.visible(a, m);
      if (!item || scan.seen.has(item.id)) continue;
      scan.seen.add(item.id);
      messages.push(messageSchema.parse(item));
    }
    const rows: Row[] = [];
    for (const item of messages.reverse()) {
      scan.latest ??= item.id;
      const old = p.items.get(item.id);
      const temp = item.clientId ? p.items.get(item.clientId) : undefined;
      if (old) {
        if (old.kind === "progress" && a.backend === "pi") item.kind = old.kind;
        item.kind ??= old.kind;
        item.at ||= old.at;
      }
      const existing =
        old?.position ?? (temp?.provisional ? temp.position : undefined);
      // Native order is oldest to newest per page. Walk backwards across
      // overlaps, leaving room for an unseen prefix and concurrent live tail.
      const position: number =
        existing !== undefined &&
        (scan.before === undefined || existing < scan.before)
          ? existing
          : scan.before !== undefined
            ? scan.before - 1
            : high + stride - 1;
      // Inserting an older admission can displace a contiguous prefix across
      // page boundaries. The old head no longer proves that prefix is ordered.
      if (old && old.position !== position) job.anchor = undefined;
      scan.before = position;
      rows.push({ item, position });
    }
    const more =
      page.nextCursor &&
      (!(job.anchor && scan.seen.has(job.anchor)) ||
        (job.missing.size && this.selected(job)));
    if (more && scan.cursors.has(page.nextCursor!))
      throw Error("Repeated history cursor");
    this.write(job, more ? (p.status ?? "loading") : "ready", rows, []);
    if (more) {
      scan.cursor = page.nextCursor!;
      scan.cursors.add(scan.cursor);
      this.enqueue(job);
    } else {
      job.anchor = scan.latest;
      job.scan = undefined;
      if (job.refresh) this.enqueue(job);
      else this.checkGap(job);
    }
  }
  dispose() {
    clearTimeout(this.timer);
    for (const job of this.jobs.values()) {
      clearTimeout(job.retry);
      this.stopGap(job);
    }
    this.selections.clear();
    this.started = false;
    this.jobs.clear();
    this.pending.clear();
    this.listeners.clear();
  }
}
