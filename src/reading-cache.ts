import type { Agent, Snapshot } from "./contracts";
import { snapshotSchema } from "./chord-contract";

const TOTAL_LIMIT = 2 * 1024 * 1024;
type Stored = { at: number; value: unknown };
const bytes = (key: string, raw: string) => (key.length + raw.length) * 2;
const quota = (error: unknown) =>
  error instanceof Error && error.name === "QuotaExceededError";

// One concrete repository for reconstructible browser data. Submission journals,
// drafts, credentials and preferences are never owned or evicted here.
export class ReadingCache {
  constructor(
    private storage: Storage,
    private prefix: string,
  ) {
    for (const key of this.keys())
      if (key.startsWith(`${this.prefix}/detail/`)) this.remove(key);
    this.trim(0);
  }
  private owns(key: string) {
    return (
      key === `${this.prefix}/snapshot` ||
      key.startsWith(`${this.prefix}/detail/`) ||
      key.startsWith(`${this.prefix}/peer-cache/`)
    );
  }
  private keys() {
    try {
      return Array.from({ length: this.storage.length }, (_, i) =>
        this.storage.key(i),
      ).filter((key): key is string => !!key && this.owns(key));
    } catch {
      return [];
    }
  }
  private remove(key: string) {
    try {
      this.storage.removeItem(key);
    } catch {
      /* Reading storage is optional. */
    }
  }
  private records() {
    return this.keys().flatMap((key) => {
      try {
        const raw = this.storage.getItem(key)!;
        const record: Stored = JSON.parse(raw);
        if (!Number.isFinite(record.at) || !("value" in record))
          throw new Error("Invalid reading copy");
        return [{ key, raw, ...record }];
      } catch {
        this.remove(key);
        return [];
      }
    });
  }
  private trim(required: number) {
    const records = this.records().sort((a, b) => a.at - b.at);
    let total = records.reduce((sum, r) => sum + bytes(r.key, r.raw), required);
    for (const record of records) {
      if (total <= TOTAL_LIMIT) break;
      this.remove(record.key);
      total -= bytes(record.key, record.raw);
    }
  }
  reclaim() {
    for (const key of this.keys()) this.remove(key);
  }
  // Required device data may reclaim reading copies, but failure is still visible
  // to its caller. It must not be silently treated as a durable submission.
  writeDevice(key: string, value: string) {
    try {
      this.storage.setItem(key, value);
    } catch (error) {
      if (!quota(error)) throw error;
      this.reclaim();
      this.storage.setItem(key, value);
    }
  }
  private save(key: string, value: unknown, at = Date.now()) {
    const raw = JSON.stringify({ at, value });
    this.remove(key);
    if (bytes(key, raw) > TOTAL_LIMIT) return;
    this.trim(bytes(key, raw));
    try {
      this.writeDevice(key, raw);
    } catch {
      /* Do not interrupt live updates. */
    }
  }
  private read(key: string) {
    try {
      const raw = this.storage.getItem(key);
      if (!raw) return null;
      const record: Stored = JSON.parse(raw);
      if (!Number.isFinite(record.at) || !("value" in record))
        throw new Error("Invalid reading copy");
      this.save(key, record.value);
      return record.value;
    } catch {
      this.remove(key);
      return null;
    }
  }
  readSnapshot(): Snapshot | null {
    const result = snapshotSchema.safeParse(
      this.read(`${this.prefix}/snapshot`),
    );
    return result.success ? result.data : null;
  }
  saveSnapshot(snapshot: Snapshot) {
    this.save(`${this.prefix}/snapshot`, snapshot);
  }
  readPeerSnapshot(id: string): { agents: Agent[]; lastSeen?: number } {
    const value = this.read(`${this.prefix}/peer-cache/${id}`) as {
      agents?: unknown;
      lastSeen?: number;
    } | null;
    const result = snapshotSchema.safeParse({
      agents: value?.agents,
      settings: null,
      revision: 0,
    });
    return {
      agents: result.success ? result.data.agents : [],
      lastSeen: Number.isFinite(value?.lastSeen) ? value!.lastSeen : undefined,
    };
  }
  savePeerSnapshot(id: string, agents: Agent[], lastSeen?: number) {
    this.save(`${this.prefix}/peer-cache/${id}`, { agents, lastSeen });
  }
}
