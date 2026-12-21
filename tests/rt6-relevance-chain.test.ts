import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addLedgerEntry } from "../src/context/ledger/store.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { logRelevance, takeRelevance } from "../src/graph/engine/ledger-relevance.ts";

describe("rt6 relevance logged keys across session chain", () => {
  test("a relevance note logged in turn 1 is not re-emitted in turn 2 for the unchanged file", () => {
    const base = mkdtempSync(join(tmpdir(), "rb-07-"));
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    writeFileSync(join(root, "SPEC.md"), "Reset tokens last 24 hours.\n", "utf8");
    const db = openLog(":memory:");
    try {
      startRun(db, "t1");
      addLedgerEntry(db, "t1", { runId: "t1" }, { kind: "decision", text: "Reset tokens must last 15 minutes.", source: "note_decision", seq: 1 });
      const rc1 = { db, runId: "t1", opts: { projectRoot: root, stateDir, codeGraph: { ledger: true } }, pendingRelevance: [] } as any;
      const first = takeRelevance(rc1, [{ source: "user", item: { kind: "user_text", text: "Implement SPEC.md" } }]);
      expect(first.hits).toHaveLength(1);
      logRelevance(rc1, first.hits);

      startRun(db, "t2");
      appendEvent(db, "t2", "session.handover", { fromRunId: "t1" }, { actor: "kernel" });
      const rc2 = { db, runId: "t2", opts: { projectRoot: root, stateDir, codeGraph: { ledger: true } }, pendingRelevance: [] } as any;
      const second = takeRelevance(rc2, [{ source: "user", item: { kind: "user_text", text: "Continue with SPEC.md" } }]);
      expect(second.hits).toHaveLength(0);
    } finally {
      db.close();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
