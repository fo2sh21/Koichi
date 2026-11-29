import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { scripted } from "./scripted-provider.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-bodybudget-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function bodyBudgetManifest(): GraphManifestSpec {
  return {
    id: "body-budget-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "l1",
    nodes: [
      {
        id: "l1",
        kind: "loop",
        declaredEffectClass: "file_write",
        maxIterations: 10,
        terminationCondition: { op: "eq", path: "done", value: true },
        bodyEntryNodeId: "b-act",
        bodyNodes: [
          { id: "b-act", kind: "act", tool: "write_file", args: { path: "w.txt", content: "a" } },
          { id: "b-reason", kind: "reason", declaredEffectClass: "file_write" },
          { id: "b-verify", kind: "verify", verifier: { verifierKind: "file_hash", path: "w.txt" } },
        ],
        bodyEdges: [
          { from: "b-act", to: "b-reason" },
          { from: "b-reason", to: "b-verify" },
        ],
      },
      { id: "s-end", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "l1", to: "s-end" }],
  };
}

function payloadOf(e: { payload: string }): Record<string, unknown> {
  return JSON.parse(e.payload) as Record<string, unknown>;
}

function countToolResults(db: ReturnType<typeof openLog>, runId: string, nodeId: string): number {
  return readRun(db, runId).filter((e) => {
    if (e.kind !== "tool.result") return false;
    try {
      return (payloadOf(e).nodeId as unknown) === nodeId;
    } catch {
      return false;
    }
  }).length;
}

describe("LoopNode bodyNodes checks the budget between iterations", () => {
  test("budget exhaustion pauses at the loop boundary without starting another body iteration", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      const out = await runGraph(db, "body-budget", bodyBudgetManifest(), {
        mode: "build",
        projectRoot: root,
        stateDir,
        maxSteps: 1,
        repeatedCallWarn: 99,
        repeatedCallPause: 99,
        provider: scripted(async () => ({
          proposals: [{ tool: "write_file", args: { path: "w.txt", content: "b" } }],
          stopReason: "continue",
          tokensIn: 5,
          tokensOut: 5,
        })),
      });
      expect(out.status).toBe("paused");
      expect(out.pauseReason).toBe("budget_threshold");
      expect(readRun(db, "body-budget").some((e) => e.kind === "budget.exceeded")).toBe(true);
      expect(readRun(db, "body-budget").filter((e) => e.kind === "model.turn")).toHaveLength(1);
      expect(countToolResults(db, "body-budget", "b-act")).toBe(1);
      expect(countToolResults(db, "body-budget", "b-reason")).toBe(1);

      const resumed = await resumeGraph(db, "body-budget", {
        mode: "build",
        projectRoot: root,
        stateDir,
        budgetGrant: { grantSteps: 100 },
        provider: scripted(async () => ({
          finalAnswer: "done",
          stopReason: "completed",
          tokensIn: 5,
          tokensOut: 5,
        })),
      });
      expect(resumed.status).toBe("succeeded");
      expect(countToolResults(db, "body-budget", "b-act")).toBe(2);
    } finally {
      db.close();
    }
  });
});
