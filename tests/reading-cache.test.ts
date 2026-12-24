import { expect, test } from "bun:test";
import { ReadingCache } from "../src/reading-cache";
import {
  retainTranscriptPositions,
  saveTranscriptPosition,
  transcriptPositions,
} from "../src/transcript-state";

test("authoritative removal prevents timeline teardown from restoring a closed position", () => {
  const position = {
    scroll: 120,
    follow: false,
    measurements: [],
    headerHeight: 0,
    width: 800,
    height: 600,
    reports: new Set<string>(),
  };
  saveTranscriptPosition("position-peer:closed", position);
  saveTranscriptPosition("other-position-peer:open", position);
  retainTranscriptPositions("position-peer", new Set(["position-peer:open"]));
  // The mounted timeline destroys after App adopts the authoritative removal.
  saveTranscriptPosition("position-peer:closed", position);
  expect(transcriptPositions.has("position-peer:closed")).toBe(false);
  saveTranscriptPosition("position-peer:open", position);
  expect(transcriptPositions.get("position-peer:open")).toBe(position);
  expect(transcriptPositions.get("other-position-peer:open")).toBe(position);
  // Navigation and disconnection do not supply authoritative removal.
  saveTranscriptPosition("position-peer:open", { ...position, scroll: 240 });
  expect(transcriptPositions.get("position-peer:open")?.scroll).toBe(240);
  transcriptPositions.clear();
});

class MemoryStorage implements Storage {
  records = new Map<string, string>();
  quota = Infinity;
  unavailable = false;
  get length() {
    return this.records.size;
  }
  key(index: number) {
    return [...this.records.keys()][index] ?? null;
  }
  getItem(key: string) {
    return this.records.get(key) ?? null;
  }
  removeItem(key: string) {
    this.records.delete(key);
  }
  clear() {
    this.records.clear();
  }
  setItem(key: string, value: string) {
    if (this.unavailable)
      throw new DOMException("Storage unavailable", "SecurityError");
    const entries = new Map(this.records).set(key, value);
    const size = [...entries].reduce(
      (sum, [k, v]) => sum + (k.length + v.length) * 2,
      0,
    );
    if (size > this.quota)
      throw new DOMException("exceeded the quota", "QuotaExceededError");
    this.records = entries;
  }
}
const prefix = "flickgrove/http://fixture.invalid";
test("quota recovery reclaims only reading copies; unavailable storage never throws on cache writes", () => {
  const storage = new MemoryStorage(),
    cache = new ReadingCache(storage, prefix);
  cache.savePeerSnapshot("peer", [], 1);
  storage.setItem(`${prefix}/peers`, "credential");
  storage.quota = 400;
  expect(() =>
    cache.saveSnapshot({ agents: [], settings: null, revision: 1 }),
  ).not.toThrow();
  expect(cache.readSnapshot()?.revision).toBe(1);
  expect(storage.getItem(`${prefix}/peers`)).toBe("credential");
  expect(cache.readPeerSnapshot("peer").lastSeen).toBeUndefined();
  storage.unavailable = true;
  expect(() => cache.savePeerSnapshot("peer", [], 1)).not.toThrow();
  expect(() =>
    cache.writeDevice(`${prefix}/outgoing/op`, "must persist"),
  ).toThrow();
});
