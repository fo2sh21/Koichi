import { test } from "node:test";
import assert from "node:assert/strict";
import { openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript, loadTranscriptItem } from "../src/core/transcript.ts";

test("transcript blobs round-trip through the database blob table (Node returns Uint8Array)", () => {
  const db = openLog(":memory:");
  startRun(db, "r");
  const item = { kind: "user_text" as const, text: "é → ok" };
  const { stored } = appendTranscript(db, "r", [{ source: "user", item }]);
  assert.deepEqual(loadTranscriptItem(db, stored.meta[0].blobRef), item);
  db.close();
});
