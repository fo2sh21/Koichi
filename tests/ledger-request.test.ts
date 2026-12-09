import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { LEDGER_HEADING } from "../src/context/ledger/ledger.ts";
import { addLedgerEntry, retireLedgerEntry } from "../src/context/ledger/store.ts";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { readRun } from "../src/core/event-log.ts";
import { governBeforeTurn } from "../src/graph/engine/govern-turn.ts";
import { appendToolResult, noteAppended, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import type { StreamEvent } from "../src/providers/types.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { isSummaryRequest, ledgerCopies, ledgerRun, SUMMARY, turn } from "./ledger-helper.ts";

describe("ledger in the request", () => {
  test("an empty ledger adds nothing", async () => {
    const { rc } = ledgerRun("empty");
    const req = await turn(rc(), "start task");
    expect(ledgerCopies(req)).toHaveLength(0);
  });

  test("delivered once, re-sent only on change, and after a forced compaction", async () => {
    const { db, rc } = ledgerRun("r");
    await turn(rc(), "start task");
    addLedgerEntry(db, "r", { runId: "r" }, { kind: "decision", text: "tokens must be 15 minutes, single use", source: "user_message", seq: 1 });
    const second = await turn(rc(), undefined);
    expect(ledgerCopies(second)).toHaveLength(1);
    expect(JSON.stringify(ledgerCopies(second)[0])).toContain("tokens must be 15 minutes, single use");
    const third = await turn(rc(), undefined, 100_000);
    expect(ledgerCopies(third)).toHaveLength(1);

    const forced = rc({ forceCompaction: true });
    noteAppended(forced, appendToolResult(forced, "none", true, "x".repeat(6_000)));
    const summarizer = createStubProvider((req) => stubTurn({ text: isSummaryRequest(req) ? SUMMARY : "done" }), { passBack: "none" });
    await governBeforeTurn(forced, summarizer, "loop-1", "loop-1", []);
    expect(readRun(db, "r").some((e) => e.kind === "governor.compacted")).toBe(true);
    const after = await turn(rc(), undefined);
    const msgs = (after.body.messages as { content?: unknown }[]).map((m) => JSON.stringify(m.content ?? ""));
    const summaryAt = msgs.findIndex((m) => m.includes(`## ${SUMMARY_SECTIONS[0]}`));
    expect(summaryAt).toBeGreaterThan(0);
    expect(msgs.findLastIndex((m) => m.includes(LEDGER_HEADING))).toBeGreaterThan(summaryAt);
    expect(ledgerCopies(after).length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(ledgerCopies(after).at(-1))).toContain("tokens must be 15 minutes, single use");

    retireLedgerEntry(db, "r", { runId: "r" }, "c1", "user");
    const retired = await turn(rc(), undefined);
    const last = JSON.stringify(ledgerCopies(retired).at(-1));
    expect(last).toContain("none");
    expect(last).not.toContain("15 minutes");
    expect(ledgerCopies(await turn(rc(), undefined))).toHaveLength(ledgerCopies(retired).length);
  });

  test("a ledger change on a thinking provider adds a note, not an instruction rewrite", async () => {
    const { db, rc } = ledgerRun("think", { profile: { ...OPENCODE_GO, passBack: "none", instructionFiles: "pair", governor: { effectiveWindow: 100_000 } } });
    const thinking: StreamEvent[] = [
      { type: "reasoning", field: "thinking", delta: "hmm", signature: "sig" } as StreamEvent,
      { type: "text", delta: "ok" },
      { type: "finish", reason: "stop" },
    ];
    const send = async (prompt: string | undefined) => {
      const p = createStubProvider(() => thinking, { passBack: "omit-as-run" });
      const sent = await sendModelTurn(rc(), p, "loop-1", prompt, AbortSignal.timeout(10_000));
      sent.record({ nodeId: "loop-1", proposalCount: 0, stopReason: "continue", usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
      return p.requests[0]!;
    };
    await send("start task");
    addLedgerEntry(db, "think", { runId: "think" }, { kind: "rule", text: `never write under ${homedir()}`, source: "user_message", seq: 1 });
    expect(ledgerCopies(await send(undefined))).toHaveLength(1);
    expect(ledgerCopies(await send(undefined))).toHaveLength(1);
    expect(readRun(db, "think").some((e) => e.kind === "transcript.rewrite")).toBe(false);
  });
});
