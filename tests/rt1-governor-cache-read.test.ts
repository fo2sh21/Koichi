import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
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
  const base = mkdtempSync(join(tmpdir(), `rt1-govcache-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "ok");
  return {
    db: openLog(":memory:"),
    opts: { mode: "build" as const, projectRoot: root, stateDir },
  };
}

const loopManifest: GraphManifestSpec = {
  id: "gov-cache-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    {
      id: "loop-1",
      kind: "loop",
      declaredEffectClass: "read",
      maxIterations: 5,
      terminationCondition: { op: "eq", path: "done", value: true },
    },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\nnotes`).join("\n");
const isSummaryRequest = (r: CompiledRequest) =>
  String((r.body.messages as { content?: unknown }[]).at(-1)?.content ?? "").includes("Stop working on the task");

describe("rt1: governor undercounts context when cachedInsideInput is unset", () => {
  test("OPENCODE_GO reports 9,000 cacheReadTokens + 100 inputTokens (9,100 > 8,500 level 3) yet governor never fires", async () => {
    const { db, opts } = setup("opencode-go");
    const profile: DialectProfile = {
      ...OPENCODE_GO,
      passBack: "none",
      governor: { effectiveWindow: 10_000 },
    };
    let turn = 0;
    const provider = createStubProvider((req) => {
      if (isSummaryRequest(req)) return stubTurn({ text: SUMMARY });
      turn++;
      if (turn === 1) {
        return stubTurn({
          calls: [{ name: "read_file", args: { path: "a.txt" } }],
          usage: { inputTokens: 9_100, outputTokens: 50, cacheReadTokens: 9_000 },
        });
      }
      return stubTurn({ text: "done", usage: { inputTokens: 9_200, outputTokens: 10, cacheReadTokens: 9_100 } });
    });

    const out = await runGraph(db, "gov-cache", loopManifest, {
      ...opts,
      provider,
      profile,
    });
    expect(out.status).toBe("succeeded");

    const levels = readRun(db, "gov-cache").filter((e) => e.kind === "governor.level");
    expect(levels.length).toBeGreaterThan(0);
    db.close();
  });
});
