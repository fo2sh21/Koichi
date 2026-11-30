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
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-askLast-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

const manifest = (withPre: boolean): GraphManifestSpec => ({
  id: "loop-ask-last",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: withPre ? "pre" : "l1",
  nodes: [
    ...(withPre ? [{ id: "pre", kind: "reason" as const, declaredEffectClass: "file_write" as const }] : []),
    {
      id: "l1",
      kind: "loop",
      declaredEffectClass: "file_write",
      maxIterations: 3,
      terminationCondition: { op: "eq", path: "done", value: true },
      bodyEntryNodeId: "b-reason",
      bodyNodes: [
        { id: "b-reason", kind: "reason", declaredEffectClass: "file_write" },
        { id: "b-ask", kind: "ask", question: "looks good?" },
      ],
      bodyEdges: [{ from: "b-reason", to: "b-ask" }],
    },
    { id: "v-end", kind: "verify", verifier: { verifierKind: "file_hash", targetNodeId: "b-reason" } },
    { id: "s-end", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [
    ...(withPre ? [{ from: "pre", to: "l1" }] : []),
    { from: "l1", to: "v-end" },
    { from: "v-end", to: "s-end", when: "pass" as const },
  ],
});

const writer = () =>
  scripted(async () => ({
    proposals: [{ tool: "write_file", args: { path: "body.txt", content: "x" } }],
    finalAnswer: "wrote",
    stopReason: "completed",
    tokensIn: 5,
    tokensOut: 5,
  }));

const reasonResults = (db: ReturnType<typeof openLog>): number =>
  readRun(db, "loop-ask-last").filter((e) => {
    if (e.kind !== "tool.result") return false;
    try {
      return (JSON.parse(e.payload) as { nodeId?: unknown }).nodeId === "b-reason";
    } catch {
      return false;
    }
  }).length;

describe("ask as the last loop body node", () => {
  test.each([false, true])("resume finishes the iteration instead of re-running the body (done set before loop: %p)", async (withPre) => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      const opts = { mode: "build" as const, projectRoot: root, stateDir, repeatedCallWarn: 99, repeatedCallPause: 99 };
      const paused = await runGraph(db, "loop-ask-last", manifest(withPre), { ...opts, provider: writer() });
      expect(paused.status).toBe("paused");
      expect(paused.pauseReason).toBe("awaiting-ask");
      expect(reasonResults(db)).toBe(1);

      const resumed = await resumeGraph(db, "loop-ask-last", { ...opts, answer: "yes", provider: writer() });
      expect(resumed.status).toBe("succeeded");
      expect(reasonResults(db)).toBe(1);
    } finally {
      db.close();
    }
  });

  test("nested: resumes after an ask-last outer body count iterations like an uninterrupted run", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const nested: GraphManifestSpec = {
      id: "nested-ask-last",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "outer",
      nodes: [
        {
          id: "outer",
          kind: "loop",
          declaredEffectClass: "file_write",
          maxIterations: 3,
          terminationCondition: { op: "eq", path: "done", value: true },
          bodyEntryNodeId: "inner",
          bodyNodes: [
            {
              id: "inner",
              kind: "loop",
              declaredEffectClass: "file_write",
              maxIterations: 3,
              terminationCondition: { op: "eq", path: "done", value: true },
              bodyEntryNodeId: "inner-reason",
              bodyNodes: [{ id: "inner-reason", kind: "reason", declaredEffectClass: "file_write" }],
              bodyEdges: [],
            },
            { id: "outer-ask", kind: "ask", question: "again?" },
          ],
          bodyEdges: [{ from: "inner", to: "outer-ask" }],
        },
        { id: "s-end", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "outer", to: "s-end" }],
    };
    try {
      const opts = { mode: "build" as const, projectRoot: root, stateDir, repeatedCallWarn: 99, repeatedCallPause: 99 };
      const first = await runGraph(db, "nested-ask-last", nested, { ...opts, provider: writer() });
      const statuses: string[] = [first.status];
      for (let k = 0; k < 5 && statuses[statuses.length - 1] === "paused"; k++) {
        const r = await resumeGraph(db, "nested-ask-last", { ...opts, answer: "yes", provider: writer() });
        statuses.push(r.status);
      }
      expect(statuses).toEqual(["paused", "paused", "paused", "failed"]);
      const asks = readRun(db, "nested-ask-last").filter((e) => e.kind === "run.paused").length;
      expect(asks).toBe(3);
    } finally {
      db.close();
    }
  });
});
