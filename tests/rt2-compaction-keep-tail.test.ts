import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { openLog } from "../src/core/event-log.ts";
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
  const base = mkdtempSync(join(tmpdir(), `rt2-keeptail-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "small.txt"), "ok");
  writeFileSync(join(root, "mid.txt"), "m".repeat(7_000));
  return {
    db: openLog(":memory:"),
    opts: { mode: "build" as const, projectRoot: root, stateDir },
  };
}

const loopManifest: GraphManifestSpec = {
  id: "rt2-keep-tail-overflow",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    {
      id: "loop-1",
      kind: "loop",
      declaredEffectClass: "read",
      prompt: "inspect files",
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

describe("incomplete keepTail fallback in compact()", () => {
  test("1-turn stretch after an earlier compaction falls back to keepTail 0 instead of overflowing", async () => {
    const { db, opts } = setup("after-first-compaction");
    const profile = localProfile("http://127.0.0.1:9/v1", {
      governor: { effectiveWindow: 4_000 },
    });

    let modelTurn = 0;
    const provider = createStubProvider((req) => {
      if (isSummaryRequest(req)) {
        return stubTurn({ text: SUMMARY });
      }
      modelTurn++;
      if (modelTurn === 1 || modelTurn === 2) {
        return stubTurn({
          calls: [{ name: "read_file", args: { path: "mid.txt" } }],
          usage: { inputTokens: 2_200, outputTokens: 100 },
        });
      }
      return stubTurn({ text: "done" });
    });

    const out = await runGraph(db, "r-second-compaction", loopManifest, {
      ...opts,
      provider,
      profile,
    });

    expect(out.status).toBe("succeeded");
    db.close();
  });

  test("2-turn transcript where turn 2 in keepTail exceeds Level 3 falls back to keepTail 0", async () => {
    const { db, opts } = setup("two-turns-heavy-tail");
    const profile = localProfile("http://127.0.0.1:9/v1", {
      governor: { effectiveWindow: 4_000 },
    });

    let modelTurn = 0;
    const provider = createStubProvider((req) => {
      if (isSummaryRequest(req)) {
        return stubTurn({ text: SUMMARY });
      }
      modelTurn++;
      if (modelTurn === 1) {
        return stubTurn({
          calls: [{ name: "read_file", args: { path: "small.txt" } }],
          usage: { inputTokens: 1_000, outputTokens: 40 },
        });
      }
      if (modelTurn === 2) {
        return stubTurn({
          calls: [{ name: "read_file", args: { path: "mid.txt" } }],
          usage: { inputTokens: 2_200, outputTokens: 100 },
        });
      }
      return stubTurn({ text: "done" });
    });

    const out = await runGraph(db, "r-two-turn-tail", loopManifest, {
      ...opts,
      provider,
      profile,
    });

    expect(out.status).toBe("succeeded");
    db.close();
  });
});
