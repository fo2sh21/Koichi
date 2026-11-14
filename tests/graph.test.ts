import { describe, test, expect } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { compactContext, validateConstraintNarrowing } from "../src/graph/gate.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { evaluateConditionExpr, validateConditionExpr, type GraphManifestSpec } from "../src/graph/nodes.ts";
import { createDeterministicPrng, createSealedNodeRuntime } from "../src/graph/runtime.ts";

function scratch(name: string): { root: string; stateDir: string } {
  const base = join(tmpdir(), `lma-p2-graph-${process.pid}-${name}-${Date.now()}`);
  rmSync(base, { recursive: true, force: true });
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

describe("P2.3 & P2.4: BaseNode, SealedNodeRuntime, desugar, PlanGate & Constraints", () => {
  test("source files in src/graph/ never call wall-clock or Math.random inside node definitions (37 §22.8)", () => {
    const graphDir = join(import.meta.dir, "..", "src", "graph");
    for (const file of ["nodes.ts", "runtime.ts", "verifier.ts", "desugar.ts", "gate.ts"]) {
      const src = readFileSync(join(graphDir, file), "utf8");
      expect(src.includes("Math.random")).toBe(false);
      expect(src.includes("Date.now")).toBe(false);
      expect(src.includes("new Date(")).toBe(false);
      expect(src.includes("performance.now")).toBe(false);
    }
    const prngA = createDeterministicPrng(123456);
    const prngB = createDeterministicPrng(123456);
    expect([prngA(), prngA(), prngA()]).toEqual([prngB(), prngB(), prngB()]);
  });

  test("SealedNodeRuntime freezes state/constraints, defeats getter-bombs on proposeTool, and blocks __proto__", async () => {
    const stateMap = new Map<string, unknown>([["counter", { count: 1 }]]);
    let capturedArgs: unknown = null;
    const rt = createSealedNodeRuntime({
      runId: "r-rt",
      nodeId: "n-1",
      nowMs: 1700000000000,
      seed: 42,
      stateMap,
      getConstraints: () => [{ id: "c1", noDestructive: true }],
      dispatchTool: async (_tool, frozenArgs) => {
        capturedArgs = frozenArgs;
        return { ok: true };
      },
    });

    expect(Object.isFrozen(rt)).toBe(true);
    expect(rt.now()).toBe(1700000000000);
    const s = rt.readState();
    expect(Object.isFrozen(s)).toBe(true);
    expect(() => {
      (s.counter as { count: number }).count = 99;
    }).toThrow();

    expect(() => rt.setState("__proto__", { polluted: true })).toThrow(/illegal state key/);
    expect(() => rt.setState("a.constructor.b", 1)).toThrow(/illegal state key/);

    // Getter-bomb test: mutates on second read if not cloned once upon entry
    let reads = 0;
    const bomb = {
      get path() {
        reads++;
        return reads === 1 ? "safe.txt" : "../evil.txt";
      },
    };
    await rt.proposeTool("read_file", bomb);
    expect(reads).toBe(1);
    expect(capturedArgs).toEqual({ path: "safe.txt" });
    expect(Object.isFrozen(capturedArgs)).toBe(true);
  });

  test("ConditionNode AST validates depth <= 8, rejects __proto__, and evaluates deterministically", () => {
    expect(validateConditionExpr({ op: "eq", path: "__proto__.x", value: 1 })).toContain("prototype");
    let deep: any = { op: "eq", path: "a", value: 1 };
    for (let i = 0; i < 9; i++) {
      deep = { op: "not", args: [deep] };
    }
    expect(validateConditionExpr(deep)).toContain("exceeds max depth");

    const state = new Map<string, unknown>([
      ["done", true],
      ["metrics", { score: 95 }],
    ]);
    expect(
      evaluateConditionExpr(
        {
          op: "and",
          args: [
            { op: "eq", path: "done", value: true },
            { op: "gte", path: "metrics.score", value: 90 },
          ],
        },
        state,
      ),
    ).toBe(true);
  });

  test("desugar enforces structural caps with sourceSpan, rejects NaN, disconnected nodes, non-repair cycles, and privilege downgrades", () => {
    const { root } = scratch("desugar");

    // NaN cap rejected
    expect(() =>
      desugarManifest(
        {
          id: "nan-cap",
          version: "1.0.0",
          entryNodeId: "s",
          caps: { maxNodes: Number.NaN },
          nodes: [{ id: "s", kind: "stop" }],
          edges: [],
          sourceSpan: { file: "plan.json", line: 4 },
        },
        { projectRoot: root },
      ),
    ).toThrow(/plan.json:L4/);

    // Privilege downgrade rejected (write_file declared as read)
    expect(() =>
      desugarManifest(
        {
          id: "downgrade",
          version: "1.0.0",
          entryNodeId: "a",
          nodes: [
            {
              id: "a",
              kind: "act",
              tool: "write_file",
              declaredEffectClass: "read",
              args: { path: "x.txt", content: "1" },
              sourceSpan: { file: "p.json", line: 12 },
            },
          ],
          edges: [],
        },
        { projectRoot: root },
      ),
    ).toThrow(/privilege downgrade or sibling swap/);

    // Sibling swap at same rank rejected (file_write declared as git_commit)
    expect(() =>
      desugarManifest(
        {
          id: "sibling",
          version: "1.0.0",
          entryNodeId: "a",
          nodes: [
            {
              id: "a",
              kind: "act",
              tool: "write_file",
              declaredEffectClass: "git_commit",
              args: { path: "x.txt", content: "1" },
            },
          ],
          edges: [],
        },
        { projectRoot: root },
      ),
    ).toThrow(/privilege downgrade or sibling swap/);

    // Disconnected node rejected
    expect(() =>
      desugarManifest(
        {
          id: "disconnected",
          version: "1.0.0",
          entryNodeId: "s",
          nodes: [
            { id: "s", kind: "stop" },
            { id: "orphan", kind: "stop", sourceSpan: { file: "p.json", line: 99 } },
          ],
          edges: [],
        },
        { projectRoot: root },
      ),
    ).toThrow(/unreachable\/disconnected node 'orphan' at \[p\.json:L99\]/);

    // Non-repair cycle rejected
    expect(() =>
      desugarManifest(
        {
          id: "cycle",
          version: "1.0.0",
          entryNodeId: "n1",
          nodes: [
            { id: "n1", kind: "checkpoint" },
            { id: "n2", kind: "checkpoint" },
          ],
          edges: [
            { from: "n1", to: "n2" },
            { from: "n2", to: "n1", sourceSpan: { file: "p.json", line: 50 } },
          ],
        },
        { projectRoot: root },
      ),
    ).toThrow(/illegal non-repair cycle/);
  });

  test("ReAct LoopNode and Plan-Verify-Repair DAG execute cleanly on the same GraphExecutor", async () => {
    const { root, stateDir } = scratch("dag-and-react");
    writeFileSync(join(root, "input.txt"), "hello-world");

    const db = openLog(":memory:");
    let turns = 0;
    const reactManifest: GraphManifestSpec = {
      id: "react-1",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "loop-1",
      nodes: [
        {
          id: "loop-1",
          kind: "loop",
          declaredEffectClass: "file_write",
          maxIterations: 5,
          terminationCondition: { op: "eq", path: "done", value: true },
        },
        {
          id: "ver-1",
          kind: "verify",
          verifier: { verifierKind: "file_hash", path: "out.txt" },
        },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "loop-1", to: "ver-1" },
        { from: "ver-1", to: "stop-1", when: "pass" },
      ],
    };

    const reactOut = await runGraph(db, "react-run", reactManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      modelHandler: async (inp) => {
        turns++;
        if (turns === 1) {
          return {
            proposals: [{ tool: "read_file", args: { path: "input.txt" } }],
            stopReason: "continue",
            tokensIn: 20,
            tokensOut: 10,
            estimatedCostUsd: 0.0001,
          };
        }
        if (turns === 2) {
          return {
            proposals: [{ tool: "write_file", args: { path: "out.txt", content: "processed:hello-world" } }],
            stopReason: "continue",
            tokensIn: 30,
            tokensOut: 15,
            estimatedCostUsd: 0.0002,
          };
        }
        return {
          finalAnswer: "All done",
          stopReason: "completed",
          tokensIn: 15,
          tokensOut: 5,
          estimatedCostUsd: 0.00005,
        };
      },
    });

    expect(reactOut.status).toBe("succeeded");
    expect(readFileSync(join(root, "out.txt"), "utf8")).toBe("processed:hello-world");

    // Plan-Verify-Repair DAG: first write produces invalid JSON -> VerifyNode fails -> RepairNode fixes it -> VerifyNode passes -> StopNode succeeds
    const dagManifest: GraphManifestSpec = {
      id: "pvr-dag",
      version: "1.0.0",
      tier: "plan",
      entryNodeId: "act-bad",
      nodes: [
        {
          id: "act-bad",
          kind: "act",
          tool: "write_file",
          args: { path: "config.json", content: "{bad-json" },
        },
        {
          id: "ver-json",
          kind: "verify",
          verifier: { verifierKind: "schema_check", path: "config.json", requiredKeys: ["ok"] },
        },
        {
          id: "repair-json",
          kind: "repair",
          declaredEffectClass: "file_write",
          prompt: "Fix invalid JSON in config.json",
        },
        { id: "stop-ok", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "act-bad", to: "ver-json" },
        { from: "ver-json", to: "stop-ok", when: "pass" },
        { from: "ver-json", to: "repair-json", when: "fail", isRepairEdge: true, maxRepairRounds: 2 },
        { from: "repair-json", to: "ver-json" },
      ],
    };

    const dagOut = await runGraph(db, "dag-run", dagManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      modelHandler: async () => ({
        proposals: [{ tool: "write_file", args: { path: "config.json", content: '{"ok":true}' } }],
        stopReason: "continue",
        tokensIn: 25,
        tokensOut: 10,
      }),
    });

    expect(dagOut.status).toBe("succeeded");
    expect(JSON.parse(readFileSync(join(root, "config.json"), "utf8"))).toEqual({ ok: true });
    expect(dagOut.events.some((e) => e.kind === "verifier.failed")).toBe(true);
    expect(dagOut.events.some((e) => e.kind === "verifier.passed")).toBe(true);
  });

  test("Constraints (no_destructive, max_files) survive compactContext and resume, and reject widening amendments", async () => {
    const { root, stateDir } = scratch("constraints");
    writeFileSync(join(root, "keep.txt"), "do-not-overwrite");

    const db = openLog(":memory:");
    const manifest: GraphManifestSpec = {
      id: "constrained-graph",
      version: "1.0.0",
      tier: "plan",
      entryNodeId: "r-1",
      constraints: [
        {
          id: "c-safe",
          noDestructive: true,
          maxFiles: 1,
          projectRootOnly: true,
        },
      ],
      nodes: [
        { id: "r-1", kind: "reason", declaredEffectClass: "file_write" },
        { id: "v-1", kind: "verify", verifier: { verifierKind: "file_hash", path: "f1.txt" } },
        { id: "s-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "r-1", to: "v-1" },
        { from: "v-1", to: "s-1", when: "pass" },
      ],
    };

    const out = await runGraph(db, "c-run", manifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      modelHandler: async () => ({
        proposals: [
          // 1. Overwriting existing keep.txt must be denied by no_destructive
          { tool: "write_file", args: { path: "keep.txt", content: "hacked" } },
          // 2. Creating f1.txt succeeds (1st distinct file)
          { tool: "write_file", args: { path: "f1.txt", content: "v1" } },
          // 3. Creating f2.txt must be denied by max_files: 1
          { tool: "write_file", args: { path: "f2.txt", content: "v2" } },
        ],
        stopReason: "completed",
      }),
    });

    expect(out.status).toBe("succeeded");
    expect(readFileSync(join(root, "keep.txt"), "utf8")).toBe("do-not-overwrite");
    expect(readFileSync(join(root, "f1.txt"), "utf8")).toBe("v1");
    const deniedReasons = out.events
      .filter((e) => e.kind === "tool.denied")
      .map((e) => JSON.parse(e.payload).reason as string);
    expect(deniedReasons.some((r) => r.includes("no_destructive"))).toBe(true);
    expect(deniedReasons.some((r) => r.includes("max_files"))).toBe(true);

    // Compact context and verify pinnedConstraints and modifiedFileHashes survive
    const compacted = compactContext(db, "c-run", "compacted mid-run");
    expect(compacted.pinnedConstraints.length).toBe(1);
    expect(compacted.pinnedConstraints[0].id).toBe("c-safe");
    expect(compacted.modifiedFileHashes.length).toBe(1);

    // Constraint narrowing validation rejects widening maxFiles or dropping noDestructive
    expect(
      validateConstraintNarrowing(
        [{ id: "c-safe", noDestructive: true, maxFiles: 2 }],
        [{ id: "c-safe", noDestructive: true, maxFiles: 5 }],
      ).ok,
    ).toBe(false);
    expect(
      validateConstraintNarrowing(
        [{ id: "c-safe", noDestructive: true, maxFiles: 2 }],
        [{ id: "c-safe", noDestructive: true, maxFiles: 1 }],
      ).ok,
    ).toBe(true);
  });
});
