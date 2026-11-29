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
  const base = mkdtempSync(join(tmpdir(), "lma-nestedloop-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function nestedManifest(): GraphManifestSpec {
  return {
    id: "nested-same-id",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "dup",
    nodes: [
      {
        id: "dup",
        kind: "loop",
        declaredEffectClass: "file_write",
        maxIterations: 5,
        terminationCondition: { op: "eq", path: "done", value: true },
        bodyEntryNodeId: "dup",
        bodyNodes: [
          {
            id: "dup",
            kind: "loop",
            declaredEffectClass: "file_write",
            maxIterations: 5,
            terminationCondition: { op: "eq", path: "done", value: true },
            bodyEntryNodeId: "inner-reason",
            bodyNodes: [{ id: "inner-reason", kind: "reason", declaredEffectClass: "file_write" }],
            bodyEdges: [],
          },
          { id: "outer-ask", kind: "ask", question: "continue outer?" },
          { id: "outer-tail", kind: "reason", declaredEffectClass: "read" },
        ],
        bodyEdges: [
          { from: "dup", to: "outer-ask" },
          { from: "outer-ask", to: "outer-tail" },
        ],
      },
      { id: "s-end", kind: "stop", stopDisposition: "succeeded" },
      {
        id: "v-end",
        kind: "verify",
        verifier: { verifierKind: "file_hash", targetNodeId: "inner-reason" },
      },
    ],
    edges: [
      { from: "dup", to: "v-end" },
      { from: "v-end", to: "s-end", when: "pass" },
    ],
  };
}

describe("resume keys loop frames by path with nested same-id loops", () => {
  test("pause after the inner loop completes resumes the outer loop", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      const paused = await runGraph(db, "nested-same-id", nestedManifest(), {
        mode: "build",
        projectRoot: root,
        stateDir,
        repeatedCallWarn: 99,
        repeatedCallPause: 99,
        provider: scripted(async () => ({
          proposals: [{ tool: "write_file", args: { path: "inner.txt", content: "deep" } }],
          finalAnswer: "inner done",
          stopReason: "completed",
          tokensIn: 5,
          tokensOut: 5,
        })),
      });
      expect(paused.status).toBe("paused");
      expect(paused.pauseReason).toBe("awaiting-ask");

      const resumed = await resumeGraph(db, "nested-same-id", {
        mode: "build",
        projectRoot: root,
        stateDir,
        answer: "yes",
        provider: scripted(async () => ({
          finalAnswer: "outer done",
          stopReason: "completed",
          tokensIn: 5,
          tokensOut: 5,
        })),
      });
      expect(resumed.status).toBe("succeeded");
      const innerWrites = readRun(db, "nested-same-id").filter((e) => {
        if (e.kind !== "tool.result") return false;
        try {
          return (JSON.parse(e.payload) as { nodeId?: unknown }).nodeId === "inner-reason";
        } catch {
          return false;
        }
      });
      expect(innerWrites).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
