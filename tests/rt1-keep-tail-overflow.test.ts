import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { localProfile } from "../src/providers/profiles.ts";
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
  const base = mkdtempSync(join(tmpdir(), `rt1-keeptail-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "mid.txt"), "m".repeat(3_600));
  return {
    db: openLog(":memory:"),
    opts: { mode: "build" as const, projectRoot: root, stateDir },
  };
}

const loopManifest: GraphManifestSpec = {
  id: "keep-tail-overflow",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    {
      id: "loop-1",
      kind: "loop",
      declaredEffectClass: "read",
      prompt: "inspect mid.txt",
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

describe("keepTail: 2 skips summarization and causes immediate context_overflow", () => {
  test("1-turn transcript at level 3 summarizes instead of overflowing", async () => {
    const { db, opts } = setup("one-turn");
    const profile = localProfile("http://127.0.0.1:9/v1", {
      governor: { effectiveWindow: 4_000 },
    });

    let summaryCalls = 0;
    const provider = createStubProvider((req, turn) => {
      if (isSummaryRequest(req)) {
        summaryCalls++;
        return stubTurn({ text: SUMMARY });
      }
      if (turn === 0) {
        return stubTurn({
          calls: [{ name: "read_file", args: { path: "mid.txt" } }],
          usage: { inputTokens: 2_200, outputTokens: 100 },
        });
      }
      return stubTurn({ text: "done" });
    });

    const out = await runGraph(db, "tail-overflow", loopManifest, {
      ...opts,
      provider,
      profile,
    });

    expect(summaryCalls).toBeGreaterThan(0);
    expect(out.status).toBe("succeeded");
    expect(readRun(db, "tail-overflow").some((e) => e.kind === "governor.compacted")).toBe(true);
    db.close();
  });
});
