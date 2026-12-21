import { expect, test } from "bun:test";
import { usageBaseline } from "../src/context/measure.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { ingestTranscriptItems } from "../src/core/transcript.ts";

test("#330: usageBaseline ignores purpose='auto_pin' side-call responses", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "a2-autopin");
    const init = ingestTranscriptItems(db, [{ source: "user", item: { kind: "user_text", text: "x".repeat(120_000) } }]);
    appendEvent(db, "a2-autopin", "transcript.append", { items: init.meta }, { actor: "kernel" });

    appendEvent(db, "a2-autopin", "transcript.rewrite", { kind: "compaction", reason: "summarized", supersedes: [], items: [] }, { actor: "kernel" });

    appendEvent(
      db,
      "a2-autopin",
      "model.response",
      { nodeId: "loop-1", blobRef: "b0", finishReason: "stop", parsedVia: "text", usage: { inputTokens: 500, outputTokens: 20 }, purpose: "auto_pin" },
      { actor: "kernel" },
    );

    const next = ingestTranscriptItems(db, [{ source: "user", item: { kind: "user_text", text: "continue" } }]);
    appendEvent(db, "a2-autopin", "transcript.append", { items: next.meta }, { actor: "kernel" });

    expect(usageBaseline(db, "a2-autopin")).toBeNull();
  } finally {
    db.close();
  }
});
