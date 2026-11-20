import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { ANTHROPIC, OPENCODE_GO, type DialectProfile } from "../src/providers/profiles.ts";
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
  const base = mkdtempSync(join(tmpdir(), `rt2-govresume-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "small.txt"), "ok");
  writeFileSync(join(root, "big.txt"), "x".repeat(7_000));
  for (let i = 0; i < 10; i++) writeFileSync(join(root, `big${i}.txt`), `${i}`.padEnd(3_600, "x"));
  return {
    db: openLog(":memory:"),
    opts: { mode: "build" as const, projectRoot: root, stateDir },
  };
}

const loopManifest: GraphManifestSpec = {
  id: "rt2-gov-resume-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    {
      id: "loop-1",
      kind: "loop",
      declaredEffectClass: "read",
      maxIterations: 25,
      terminationCondition: { op: "eq", path: "done", value: true },
    },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\n${s} notes`).join("\n");
type Msg = { role: string; content?: unknown };
const msgs = (r: CompiledRequest) => r.body.messages as Msg[];
const isSummaryRequest = (r: CompiledRequest) => JSON.stringify(msgs(r).at(-1)?.content ?? "").includes("Stop working on the task");
const kinds = (db: ReturnType<typeof openLog>, runId: string, kind: string) => readRun(db, runId).filter((e) => e.kind === kind);

describe("governor state restored across pause and resume", () => {
  test("run paused on context_overflow at Level 1 compacts first on resume", async () => {
    const { db, opts } = setup("l1-overflow-resume");
    const l1Profile: DialectProfile = {
      ...OPENCODE_GO,
      passBack: "none",
      governor: { reminderTokens: 5_000 },
    };

    let reminded = false;
    const p1 = createStubProvider((req, turn) => {
      if (isSummaryRequest(req)) {
        return stubTurn({ text: "invalid summary with no headings" });
      }
      if (msgs(req).some((m) => String(m.content ?? "").includes("models work less reliably"))) {
        reminded = true;
      }
      if (reminded) {
        return stubTurn({ text: "step finished", control: { stopReason: "continue" } });
      }
      return stubTurn({
        text: "reading",
        calls: [{ name: "read_file", args: { path: `big${turn}.txt` } }],
      });
    });

    const first = await runGraph(db, "gov-l1-resume", loopManifest, {
      ...opts,
      provider: p1,
      profile: l1Profile,
    });
    expect(first.status).toBe("paused");
    expect(first.pauseReason).toBe("context_overflow");
    expect(kinds(db, "gov-l1-resume", "governor.compaction_failed")).toHaveLength(1);

    const p2 = createStubProvider((req) =>
      isSummaryRequest(req) ? stubTurn({ text: SUMMARY }) : stubTurn({ text: "done" }),
    );
    const second = await resumeGraph(db, "gov-l1-resume", {
      ...opts,
      provider: p2,
      profile: l1Profile,
    });
    expect(second.status).toBe("succeeded");
    expect(isSummaryRequest(p2.requests[0]!)).toBe(true);
    expect(kinds(db, "gov-l1-resume", "governor.compacted")).toHaveLength(1);
    db.close();
  });

  test("pausing at postGovernBudget preserves post-compaction governorFired instead of refiring Level 2", async () => {
    const { db, opts } = setup("post-govern-budget-refire");
    const govProfile: DialectProfile = {
      ...OPENCODE_GO,
      passBack: "none",
      governor: { effectiveWindow: 4_000 },
    };

    let turn = 0;
    const p1 = createStubProvider((req) => {
      if (isSummaryRequest(req)) {
        return stubTurn({
          text: SUMMARY,
          usage: { inputTokens: 1_500, outputTokens: 100, priceUsd: 0.5 },
        });
      }
      turn++;
      return stubTurn({
        calls: [{ name: "read_file", args: { path: turn === 1 ? "small.txt" : `big${turn}.txt` } }],
        usage: { inputTokens: turn === 1 ? 800 : 2_000, outputTokens: 50, priceUsd: 0.1 },
      });
    });

    const first = await runGraph(db, "gov-postbudget", loopManifest, {
      ...opts,
      maxCostUsd: 0.5,
      provider: p1,
      profile: govProfile,
    });
    expect(first.status).toBe("paused");
    expect(first.pauseReason).toBe("budget_threshold");
    expect(kinds(db, "gov-postbudget", "governor.compacted")).toHaveLength(1);
    expect(kinds(db, "gov-postbudget", "governor.level")).toHaveLength(1);

    const p2 = createStubProvider((req) =>
      isSummaryRequest(req)
        ? stubTurn({ text: SUMMARY, usage: { inputTokens: 1000, outputTokens: 50, priceUsd: 0.1 } })
        : stubTurn({ text: "done", usage: { inputTokens: 500, outputTokens: 10, priceUsd: 0.05 } }),
    );
    const second = await resumeGraph(db, "gov-postbudget", {
      ...opts,
      budgetGrant: { grantCostUsd: 1.0 },
      provider: p2,
      profile: govProfile,
    });
    expect(second.status).toBe("succeeded");
    expect(kinds(db, "gov-postbudget", "governor.level")).toHaveLength(1);
    expect(kinds(db, "gov-postbudget", "governor.compacted")).toHaveLength(1);
    db.close();
  });

  test("resuming Anthropic context_overflow at Level 1 compacts first on resume", async () => {
    const { db, opts } = setup("anthropic-overflow-l1");
    const profile: DialectProfile = {
      ...ANTHROPIC,
      instructionFiles: "off",
      governor: { reminderTokens: 2_000 },
    };

    let turn = 0;
    const failingProv = createStubProvider(
      (req) => {
        if (isSummaryRequest(req)) return stubTurn({ text: "invalid summary without sections" });
        turn++;
        if (turn === 1) {
          return stubTurn({ calls: [{ id: "c1", name: "read_file", args: { path: "big.txt" } }] });
        }
        return stubTurn({ text: "finished step", control: { stopReason: "continue" } });
      },
      { wire: "anthropic", passBack: "omit-as-run" },
    );

    const paused = await runGraph(db, "r-l1-overflow", loopManifest, {
      ...opts,
      provider: failingProv,
      profile,
    });
    expect(paused.status).toBe("paused");
    expect(paused.pauseReason).toBe("context_overflow");
    expect(kinds(db, "r-l1-overflow", "governor.compaction_failed")).toHaveLength(1);

    const resumeProv = createStubProvider(
      (req) => (isSummaryRequest(req) ? stubTurn({ text: SUMMARY }) : stubTurn({ text: "done" })),
      { wire: "anthropic", passBack: "omit-as-run" },
    );
    const resumed = await resumeGraph(db, "r-l1-overflow", {
      ...opts,
      provider: resumeProv,
      profile,
    });
    expect(resumed.status).toBe("succeeded");
    expect(kinds(db, "r-l1-overflow", "governor.compacted")).toHaveLength(1);
    expect(isSummaryRequest(resumeProv.requests[0]!)).toBe(true);
    db.close();
  });

  test("pausing at step boundary after Level 1 fired restores stepEnded and compacts on resume", async () => {
    const { db, opts } = setup("step-boundary-pause");
    const profile: DialectProfile = {
      ...ANTHROPIC,
      instructionFiles: "off",
      governor: { reminderTokens: 2_000 },
    };

    let turn = 0;
    const p1 = createStubProvider(
      () => {
        turn++;
        if (turn === 1) return stubTurn({ calls: [{ id: "c1", name: "read_file", args: { path: "big.txt" } }] });
        return stubTurn({ text: "finished step", control: { stopReason: "continue" } });
      },
      { wire: "anthropic", passBack: "omit-as-run" },
    );

    const paused = await runGraph(db, "r-l1-budget", loopManifest, {
      ...opts,
      maxSteps: 2,
      provider: p1,
      profile,
    });
    expect(paused.status).toBe("paused");
    expect(paused.pauseReason).toBe("budget_threshold");

    const p2 = createStubProvider(
      (req) => (isSummaryRequest(req) ? stubTurn({ text: SUMMARY }) : stubTurn({ text: "done" })),
      { wire: "anthropic", passBack: "omit-as-run" },
    );
    const resumed = await resumeGraph(db, "r-l1-budget", {
      ...opts,
      budgetGrant: { grantSteps: 5 },
      provider: p2,
      profile,
    });
    expect(resumed.status).toBe("succeeded");
    expect(kinds(db, "r-l1-budget", "governor.compacted")).toHaveLength(1);
    db.close();
  });
});
