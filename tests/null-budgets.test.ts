import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  budgetStatus,
  budgetWindowStatus,
  openLog,
  readRun,
  recordBudgetReset,
  startRun,
} from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { createRegistry } from "../src/tools/registry.ts";

describe("null steps budget means no steps limit", () => {
  test("startRun writes NULL; budgetStatus at 10k steps reports no limit", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "n");
      expect((db.query("SELECT max_steps FROM budgets WHERE run_id = 'n'").get() as { max_steps: number | null }).max_steps).toBeNull();
      db.exec("UPDATE budgets SET steps_used = 10000 WHERE run_id = 'n'");
      const s = budgetStatus(db, "n");
      expect(s.stepsMax).toBeNull();
      expect(s.exceeded).toBe(false);
      expect(s.reasons).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("budgetWindowStatus at 10k steps reports no steps cap", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "n");
      db.exec("UPDATE budgets SET steps_used = 10000 WHERE run_id = 'n'");
      const w = budgetWindowStatus(db, "n");
      expect(w.windowStepsMax).toBeNull();
      expect(w.zeroCapBlocked).toBe(false);
      expect(w.watchReached).toBe(false);
      expect(w.shouldPause).toBe(false);
      expect(w.reasons).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("recordBudgetReset with no grant does not throw and keeps no steps cap", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "n");
      db.exec("UPDATE budgets SET steps_used = 10000 WHERE run_id = 'n'");
      recordBudgetReset(db, "n");
      expect(budgetWindowStatus(db, "n").windowStepsMax).toBeNull();
    } finally {
      db.close();
    }
  });

  test("tokens cap pauses alone; grant keeps steps cap null", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "t", { maxTokens: 10 });
      db.exec("UPDATE budgets SET tokens_used = 10 WHERE run_id = 't'");
      const w = budgetWindowStatus(db, "t");
      expect(w.shouldPause).toBe(true);
      expect(w.reasons).toEqual(["tokens 10/10"]);
      recordBudgetReset(db, "t", { grantTokens: 20 });
      const after = budgetWindowStatus(db, "t");
      expect(after.windowStepsMax).toBeNull();
      expect(verifyProjections(db, "t")).toEqual({ ok: true, diffs: [] });
    } finally {
      db.close();
    }
  });

  test("explicit maxSteps 5 still pauses at 5", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "e", { maxSteps: 5 });
      db.exec("UPDATE budgets SET steps_used = 5 WHERE run_id = 'e'");
      const s = budgetStatus(db, "e");
      expect(s.exceeded).toBe(true);
      expect(s.reasons).toEqual(["steps 5/5"]);
      expect(budgetWindowStatus(db, "e").shouldPause).toBe(true);
    } finally {
      db.close();
    }
  });

  test("engine run with no maxSteps is never paused by a missing steps budget", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "lma-null-"));
    mkdirSync(join(tmp, "ws"), { recursive: true });
    mkdirSync(join(tmp, "state"), { recursive: true });
    for (let i = 0; i < 40; i++) writeFileSync(join(tmp, "ws", `f${i}.txt`), "x");
    const db = openLog(":memory:");
    try {
      const registry = createRegistry([
        {
          ...readFileTool,
          run: (args) => ({ path: (args as { path: string }).path, content: "x", truncated: false }),
        },
      ]);
      let turn = 0;
      const out = await runGraph(
        db,
        "long-null",
        buildReActGraph({
          id: "long-null",
          tier: "plan",
          maxIterations: 40,
          declaredEffectClass: "read",
          planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
        }),
        {
          mode: "build",
          projectRoot: join(tmp, "ws"),
          stateDir: join(tmp, "state"),
          approvePlan: true,
          registry,
          provider: createStubProvider(() => {
            turn++;
            if (turn === 31) return stubTurn({ text: "done", usage: { inputTokens: 1, outputTokens: 1 } });
            return stubTurn({
              calls: [{ name: "read_file", args: { path: `f${turn}.txt` } }],
              usage: { inputTokens: 1, outputTokens: 1 },
            });
          }),
        },
      );
      expect(out.status).toBe("succeeded");
      const kinds = readRun(db, "long-null").map((e) => e.kind);
      expect(kinds).not.toContain("budget.watch");
      expect(kinds).not.toContain("budget.exceeded");
      expect(turn).toBe(31);
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
