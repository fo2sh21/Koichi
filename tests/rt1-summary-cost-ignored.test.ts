import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { budgetStatus, openLog, readRun } from "../src/core/event-log.ts";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO, type DialectProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = mkdtempSync(join(tmpdir(), `rt1-sumcost-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "a".repeat(500));
  writeFileSync(join(root, "b.txt"), "b".repeat(500));
  return {
    db: openLog(":memory:"),
    opts: { mode: "build" as const, projectRoot: root, stateDir },
  };
}

const loopManifest: GraphManifestSpec = {
  id: "summary-cost-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    {
      id: "loop-1",
      kind: "loop",
      declaredEffectClass: "read",
      maxIterations: 10,
      terminationCondition: { op: "eq", path: "done", value: true },
    },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\nnotes`).join("\n");
const isSummaryRequest = (r: CompiledRequest) =>
  String((r.body.messages as { content?: unknown }[]).at(-1)?.content ?? "").includes("Stop working on the task");

const profile: DialectProfile = { ...OPENCODE_GO, passBack: "none", governor: { effectiveWindow: 4_000 } };

describe("rt1: summarySender ignores usage.priceUsd and unknown cost", () => {
  test("summary call with usage.priceUsd exceeding maxCostUsd is ignored in budgets.cost_used and never pauses", async () => {
    const { db, opts } = setup("known-price");
    let turn = 0;
    const provider = createStubProvider((req) => {
      if (isSummaryRequest(req)) {
        return stubTurn({
          text: SUMMARY,
          usage: { inputTokens: 1500, outputTokens: 100, providerCostUsd: 0, priceUsd: 0.6 },
        });
      }
      turn++;
      if (turn === 1) {
        return stubTurn({
          calls: [{ name: "read_file", args: { path: "a.txt" } }],
          usage: { inputTokens: 1000, outputTokens: 20, priceUsd: 0.05 },
        });
      }
      if (turn === 2) {
        return stubTurn({
          calls: [{ name: "read_file", args: { path: "b.txt" } }],
          usage: { inputTokens: 2000, outputTokens: 20, priceUsd: 0.05 },
        });
      }
      return stubTurn({ text: "done", usage: { inputTokens: 100, outputTokens: 10, priceUsd: 0.01 } });
    });

    const out = await runGraph(db, "sum-known-cost", loopManifest, {
      ...opts,
      maxCostUsd: 0.5,
      provider,
      profile,
    });

    const summaryResp = readRun(db, "sum-known-cost").find(
      (e) => e.kind === "model.response" && JSON.parse(e.payload).purpose === "summary",
    );
    expect(summaryResp).toBeDefined();
    expect(budgetStatus(db, "sum-known-cost").costUsed).toBeGreaterThanOrEqual(0.6);
    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("budget_threshold");
    db.close();
  });

  test("summary call with priceUsd: null (unknown cost) fails to pause a maxCostUsd-capped run with cost_unknown", async () => {
    const { db, opts } = setup("unknown-price");
    let turn = 0;
    const provider = createStubProvider((req) => {
      if (isSummaryRequest(req)) {
        return stubTurn({
          text: SUMMARY,
          usage: { inputTokens: 1500, outputTokens: 100, priceUsd: null },
        });
      }
      turn++;
      if (turn === 1) {
        return stubTurn({
          calls: [{ name: "read_file", args: { path: "a.txt" } }],
          usage: { inputTokens: 1000, outputTokens: 20, priceUsd: 0.05 },
        });
      }
      if (turn === 2) {
        return stubTurn({
          calls: [{ name: "read_file", args: { path: "b.txt" } }],
          usage: { inputTokens: 2000, outputTokens: 20, priceUsd: 0.05 },
        });
      }
      return stubTurn({ text: "done", usage: { inputTokens: 100, outputTokens: 10, priceUsd: 0.01 } });
    });

    const out = await runGraph(db, "sum-unknown-cost", loopManifest, {
      ...opts,
      maxCostUsd: 0.5,
      provider,
      profile,
    });

    const summaryResp = readRun(db, "sum-unknown-cost").find(
      (e) => e.kind === "model.response" && JSON.parse(e.payload).purpose === "summary",
    );
    expect(summaryResp).toBeDefined();
    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("budget_threshold");
    db.close();
  });
});
