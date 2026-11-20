import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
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
  const base = mkdtempSync(join(tmpdir(), `r3b-govbroken-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "big.txt"), "x".repeat(7_000));
  return {
    db: openLog(":memory:"),
    opts: { mode: "build" as const, projectRoot: root, stateDir },
  };
}

const loopManifest: GraphManifestSpec = {
  id: "r3b-gov-broken-loop",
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

describe("resume after a broken-only turn must not compact at the step boundary", () => {
  test("broken-only turn pauses at the step boundary and resumes WITHOUT a spurious Level 1 compaction", async () => {
    const { db, opts } = setup("broken-boundary");
    const profile: DialectProfile = {
      ...OPENCODE_GO,
      passBack: "none",
      governor: { reminderTokens: 2_000 },
    };

    let turn = 0;
    const p1 = createStubProvider((req) => {
      if (isSummaryRequest(req)) return stubTurn({ text: SUMMARY });
      turn++;
      if (turn === 1) {
        return stubTurn({
          calls: [{ id: "c1", name: "read_file", args: { path: "big.txt" } }],
          usage: { inputTokens: 2_600, outputTokens: 50 },
        });
      }
      return stubTurn({
        calls: [{ name: "", args: {} }],
        usage: { inputTokens: 2_600, outputTokens: 50 },
      });
    });

    const first = await runGraph(db, "r-broken-resume", loopManifest, {
      ...opts,
      maxSteps: 2,
      provider: p1,
      profile,
    });
    expect(first.status).toBe("paused");
    expect(first.pauseReason).toBe("budget_threshold");
    expect(p1.requests.filter(isSummaryRequest)).toHaveLength(0);
    expect(kinds(db, "r-broken-resume", "governor.compacted")).toHaveLength(0);

    const lastTurn = kinds(db, "r-broken-resume", "model.turn").at(-1)!;
    expect(JSON.parse(lastTurn.payload).proposalCount).toBe(0);

    const p2 = createStubProvider((req) =>
      isSummaryRequest(req)
        ? stubTurn({ text: SUMMARY, usage: { inputTokens: 1_000, outputTokens: 50 } })
        : stubTurn({ text: "done", usage: { inputTokens: 500, outputTokens: 10 } }),
    );
    const second = await resumeGraph(db, "r-broken-resume", {
      ...opts,
      budgetGrant: { grantSteps: 5 },
      provider: p2,
      profile,
    });
    expect(second.status).toBe("succeeded");
    expect(isSummaryRequest(p2.requests[0]!)).toBe(false);
    expect(kinds(db, "r-broken-resume", "governor.compacted")).toHaveLength(0);
    db.close();
  });
});
