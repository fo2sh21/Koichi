import { expect, test } from "bun:test";
import { chainHistory } from "../src/context/fold/chain.ts";
import { historyExpand } from "../src/context/fold/history.ts";
import { buildFoldCard } from "../src/context/fold/index-build.ts";
import { renderCard } from "../src/context/fold/render.ts";
import { renderOutput } from "../src/context/recall/handles.ts";
import { renderSpanVerbatim } from "../src/context/recall/stash-requests.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";

const KEY = ["sk", "proj", "SYNTH1234567890abcdef"].join("-");
const SPLIT = "sk-\x1b[31mproj-SYNTH1234567890abcdef";

test("historyExpand does not unmask ANSI-split value stored by appendEvent", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    const ev = appendEvent(db, "r", "tool.result", { tool: "run_cmd", ok: true, output: { stdout: SPLIT } }, { actor: "tool" });
    const exp = historyExpand([ev], ev.seq, 6000);
    expect(exp?.content ?? "").not.toContain(KEY);
  } finally {
    db.close();
  }
});

test("renderOutput does not unmask ANSI-split value", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    const ev = appendEvent(db, "r", "tool.result", { tool: "run_cmd", ok: true, output: { stdout: SPLIT } }, { actor: "tool" });
    expect(renderOutput(ev)).not.toContain(KEY);
  } finally {
    db.close();
  }
});

test("renderCard does not unmask ANSI-split value in command", () => {
  const card = buildFoldCard([
    { id: 1, seq: 1, kind: "tool.proposed", payload: JSON.stringify({ tool: "run_cmd", args: { command: `echo ${SPLIT}` } }) },
    { id: 2, seq: 2, kind: "tool.result", payload: JSON.stringify({ tool: "run_cmd", proposalId: 1, ok: true, output: { exitCode: 0, stdout: "" } }) },
  ]);
  expect(renderCard(card, "f1")).not.toContain(KEY);
});

test("renderSpanVerbatim does not unmask ANSI-split value in assistant text", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    const seq = appendTranscript(db, "r", [{ source: "model", item: { kind: "assistant", text: SPLIT, reasoning: [], toolCalls: [] } }]).event.seq;
    expect(renderSpanVerbatim(db, chainHistory(db, "r"), seq, seq)).not.toContain(KEY);
  } finally {
    db.close();
  }
});
