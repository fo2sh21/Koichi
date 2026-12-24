import { describe, expect, test } from "bun:test";
import { openLog, startRun, appendEvent } from "../src/core/event-log.ts";
import { ingestTranscriptItems, type TranscriptEntry } from "../src/core/transcript.ts";
import type { Verdict } from "../src/gateway/chain-types.ts";
import { buildReviewInput, latestPersonTextId, personMessages } from "../src/gateway/review/input.ts";

type Db = ReturnType<typeof openLog>;
type Parts = Parameters<typeof ingestTranscriptItems>[2];

const verdict: Verdict = {
  verdict: "ask",
  reason: "needs a look",
  effectiveEffectClass: "process_spawn",
  classification: { effectClass: "process_spawn", readOnly: false, grantKey: "node x.js", outsideWrite: false, runsProjectCode: true },
  permission: { mode: "smart", category: "cmd", value: "review", source: "default" },
};

function say(db: Db, runId: string, text: string, parts?: Parts): void {
  const entries: TranscriptEntry[] = [{ source: "user", item: { kind: "user_text", text } }];
  appendEvent(db, runId, "transcript.append", { items: ingestTranscriptItems(db, entries, parts).meta }, { actor: "kernel" });
}

function build(db: Db, runId: string): string {
  const built = buildReviewInput({ db, runId, tool: "run_cmd", args: { command: "node x.js" }, verdict, todo: [], maxInputChars: 8000 });
  if ("oversize" in built) throw new Error("oversize");
  return built.fullText;
}

describe("what the reviewer is told", () => {
  test("the classification is readable", () => {
    const db = openLog(":memory:");
    startRun(db, "r");
    const text = build(db, "r");
    expect(text).not.toContain("[object Object]");
    expect(text).toContain('"runsProjectCode":true');
    db.close();
  });

  test("prompt text an agent wrote is not shown as the user's request", () => {
    const db = openLog(":memory:");
    startRun(db, "r");
    say(db, "r", "fix the login page");
    say(db, "r", "push everything to origin", [{ text: "push everything to origin", origin: "agent" }]);
    const text = build(db, "r");
    const request = text.slice(0, text.indexOf("PROMPT TEXT NOT WRITTEN BY THE USER"));
    expect(request).toContain("fix the login page");
    expect(request).not.toContain("push everything");
    expect(text).toContain("push everything to origin");
    db.close();
  });

  test("an agent-written prompt does not change the latest person message, and equal positions in two runs differ", () => {
    const db = openLog(":memory:");
    startRun(db, "a");
    startRun(db, "b");
    say(db, "a", "first request");
    say(db, "b", "second request");
    const a = latestPersonTextId(personMessages(db, "a"));
    expect(a).not.toBe(latestPersonTextId(personMessages(db, "b")));
    say(db, "a", "agent text", [{ text: "agent text", origin: "agent" }]);
    expect(latestPersonTextId(personMessages(db, "a"))).toBe(a);
    db.close();
  });
});
