import { expect, test } from "bun:test";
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
