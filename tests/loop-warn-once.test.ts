import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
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
  const base = mkdtempSync(join(tmpdir(), "lma-warnonce-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "aaa");
  writeFileSync(join(root, "b.txt"), "bbb");
  return { root, stateDir };
}

function loopManifest(tier: "direct" | "auto"): GraphManifestSpec {
  return {
    id: `warnonce-loop-${tier}`,
    version: "1.0.0",
    tier,
    entryNodeId: "loop-1",
    nodes: [
      {
        id: "loop-1",
        kind: "loop",
        declaredEffectClass: "read",
        maxIterations: 20,
        terminationCondition: { op: "eq", path: "done", value: true },
      },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

function oscillate() {
  let step = 0;
  return async () => {
    step++;
    return {
      proposals: [{ tool: "read_file", args: { path: step % 2 === 1 ? "a.txt" : "b.txt" } }],
      stopReason: "continue" as const,
    };
  };
}

function repeatWarnCount(db: ReturnType<typeof openLog>, runId: string): number {
  return readRun(db, runId).filter((e) => {
    if (e.kind !== "loop.warn") return false;
    try {
      return (JSON.parse(e.payload) as { reason?: unknown }).reason === "repeated_call_warning";
    } catch {
      return false;
    }
  }).length;
}

describe("loop.warn repeated_call_warning fires once per detected cycle", () => {
  test("auto tier still fails on the breaker after a single warning", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      const out = await runGraph(db, "warnonce-auto", loopManifest("auto"), {
        mode: "build",
        projectRoot: root,
        stateDir,
        repeatedCallWarn: 2,
        repeatedCallPause: 3,
        provider: scripted(oscillate()),
      });
      expect(out.status).toBe("failed");
      expect(out.reason).toBe("repeated_call");
      expect(repeatWarnCount(db, "warnonce-auto")).toBe(1);
    } finally {
      db.close();
    }
  });

  test("direct tier still pauses on the breaker after a single warning", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      const out = await runGraph(db, "warnonce-direct", loopManifest("direct"), {
        mode: "build",
        projectRoot: root,
        stateDir,
        repeatedCallWarn: 2,
        repeatedCallPause: 3,
        provider: scripted(oscillate()),
      });
      expect(out.status).toBe("paused");
      expect(out.pauseReason).toBe("repeated_call");
      expect(repeatWarnCount(db, "warnonce-direct")).toBe(1);
    } finally {
      db.close();
    }
  });
});
