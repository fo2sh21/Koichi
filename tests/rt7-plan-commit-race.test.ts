import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { addLedgerEntry, confirmLedgerEntry, readLedger } from "../src/context/ledger/store.ts";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { planFileRules, recordInstructionHashes } from "../src/graph/engine/ledger-hooks.ts";
import { readInstructionFiles } from "../src/context/instruction-files.ts";

describe("planFileRules preview vs commit on concurrent confirm", () => {
  test("a confirm between planFileRules and commit keeps the confirmed rule and writes no dead retire", () => {
    const base = mkdtempSync(join(tmpdir(), "rt7-b14-"));
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    const db = openLog(":memory:");
    try {
      const codeGraph = effectiveCodeGraph({ ledger: true }, undefined);
      startRun(db, "sess");
      startRun(db, "r1");
      appendEvent(db, "sess", "session.turn_started", { runId: "r1", turn: 1 }, { actor: "kernel" });
      const rc = { db, runId: "r1", opts: { projectRoot: root, stateDir, codeGraph, profile: { instructionFiles: "pair" } } } as any;

      writeFileSync(join(root, "AGENTS.md"), "Never push to main.\n", "utf8");
      const files1 = readInstructionFiles(root, { stateDir });
      addLedgerEntry(db, "r1", { runId: "r1" }, { kind: "rule", text: "Never push to main.", source: "instruction_file", seq: 1, path: "AGENTS.md" });
      recordInstructionHashes(rc, files1);

      writeFileSync(join(root, "AGENTS.md"), "Always lint.\n", "utf8");
      const files2 = readInstructionFiles(root, { stateDir });
      const plan = planFileRules(rc, files2, true);
      expect(plan.preview.active.map((e) => e.text)).toEqual(["Always lint."]);

      expect(confirmLedgerEntry(db, "sess", { sessionId: "sess", runId: "r1" }, "c1")?.confirmed).toBe(true);

      plan.commit();
      const committed = readLedger(db, { sessionId: "sess", runId: "r1" });
      const deadRetires = readRun(db, "r1").filter((e) => e.kind === "constraint.retired");
      expect({ committedActive: committed.active.map((e) => e.text), deadRetires: deadRetires.length }).toEqual({
        committedActive: ["Never push to main.", "Always lint."],
        deadRetires: 0,
      });
    } finally {
      db.close();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
