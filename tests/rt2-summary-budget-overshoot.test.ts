import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { budgetStatus, openLog } from "../src/core/event-log.ts";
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
  const base = mkdtempSync(join(tmpdir(), `rt2-sumovershoot-${name}-`));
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
  id: "rt2-summary-overshoot-loop",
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

describe("summarize() stops multi-stage calls after budget breach", () => {
  test("when first summary call exceeds maxCostUsd, no retry or split calls are made and post-govern check pauses", async () => {
    const { db, opts } = setup("overshoot-cost");
    let turn = 0;
    let summaryCalls = 0;
    const provider = createStubProvider((req) => {
      if (isSummaryRequest(req)) {
        summaryCalls++;
        return stubTurn({
          text: summaryCalls < 3 ? "invalid summary" : SUMMARY,
          usage: { inputTokens: 1500, outputTokens: 100, priceUsd: 0.6 },
        });
      }
      turn++;
      return stubTurn({
        calls: [{ name: "read_file", args: { path: turn === 1 ? "a.txt" : "b.txt" } }],
        usage: { inputTokens: turn === 1 ? 1000 : 2000, outputTokens: 20, priceUsd: 0.05 },
      });
    });

    const out = await runGraph(db, "sum-overshoot", loopManifest, {
      ...opts,
      maxCostUsd: 0.5,
      provider,
      profile,
    });

    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("budget_threshold");
    expect(summaryCalls).toBe(1);
    expect(budgetStatus(db, "sum-overshoot").costUsed).toBeLessThanOrEqual(0.75);
    db.close();
  });

  test("when first summary call logs unknown cost on a maxCostUsd-capped run, no further summary calls are made", async () => {
    const { db, opts } = setup("overshoot-unknown");
    let turn = 0;
    let summaryCalls = 0;
    const provider = createStubProvider((req) => {
      if (isSummaryRequest(req)) {
        summaryCalls++;
        return stubTurn({
          text: summaryCalls < 3 ? "invalid summary" : SUMMARY,
          usage: { inputTokens: 1500, outputTokens: 100, priceUsd: null },
        });
      }
      turn++;
      return stubTurn({
        calls: [{ name: "read_file", args: { path: turn === 1 ? "a.txt" : "b.txt" } }],
        usage: { inputTokens: turn === 1 ? 1000 : 2000, outputTokens: 20, priceUsd: 0.05 },
      });
    });

    const out = await runGraph(db, "sum-unknown-overshoot", loopManifest, {
      ...opts,
      maxCostUsd: 0.5,
      provider,
      profile,
    });

    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("budget_threshold");
    expect(summaryCalls).toBe(1);
    db.close();
  });
});
