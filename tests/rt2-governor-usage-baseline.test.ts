import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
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
  const base = mkdtempSync(join(tmpdir(), `rt2-govnoop-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "ok");
  writeFileSync(join(root, "b.txt"), "ok2");
  return {
    db: openLog(":memory:"),
    opts: { mode: "build" as const, projectRoot: root, stateDir },
  };
}

const loopManifest: GraphManifestSpec = {
  id: "rt2-gov-cache-noop-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    {
      id: "loop-1",
      kind: "loop",
      declaredEffectClass: "read",
      maxIterations: 6,
      terminationCondition: { op: "eq", path: "done", value: true },
    },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\nnotes`).join("\n");
const isSummaryRequest = (r: CompiledRequest) =>
  String((r.body.messages as { content?: unknown }[]).at(-1)?.content ?? "").includes("Stop working on the task");

describe("compact() honors usage baseline", () => {
  test("when usage triggers Level 3 while byte-estimate measureLive <= target, governor compacts instead of no-oping", async () => {
    const { db, opts } = setup("cache-read-noop");
    const profile: DialectProfile = {
      ...OPENCODE_GO,
      passBack: "none",
      governor: { effectiveWindow: 10_000 },
    };

    let turn = 0;
    let summaryCalls = 0;
    const provider = createStubProvider((req) => {
      if (isSummaryRequest(req)) {
        summaryCalls++;
        return stubTurn({ text: SUMMARY });
      }
      turn++;
      if (turn === 1) {
        return stubTurn({
          calls: [{ name: "read_file", args: { path: "a.txt" } }],
          usage: { inputTokens: 9_100, outputTokens: 50, cacheReadTokens: 9_000 },
        });
      }
      if (turn === 2) {
        return stubTurn({
          calls: [{ name: "read_file", args: { path: "b.txt" } }],
          usage: { inputTokens: 9_200, outputTokens: 50, cacheReadTokens: 9_100 },
        });
      }
      return stubTurn({ text: "done", usage: { inputTokens: 9_300, outputTokens: 10, cacheReadTokens: 9_200 } });
    });

    const out = await runGraph(db, "gov-cache-noop", loopManifest, {
      ...opts,
      provider,
      profile,
    });
    expect(out.status).toBe("succeeded");

    const events = readRun(db, "gov-cache-noop");
    const compacted = events.filter((e) => e.kind === "governor.compacted");
    expect(summaryCalls).toBeGreaterThan(0);
    expect(compacted.length).toBeGreaterThan(0);
    db.close();
  });
});
