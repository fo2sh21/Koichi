import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, test, expect } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { compactContext, validateConstraintNarrowing } from "../src/graph/gate.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { evaluateConditionExpr, validateConditionExpr, type GraphManifestSpec } from "../src/graph/nodes.ts";
import {
  BaseNode,
  buildDirectGraph,
  buildPlanVerifyRepairGraph,
  buildReActGraph,
  hydrateGraphNode,
  MergeNode,
  SpawnNode,
} from "../src/graph/nodes.ts";
import { createDeterministicPrng, createSealedNodeRuntime } from "../src/graph/runtime.ts";
import { scripted } from "./scripted-provider.ts";

function scratch(name: string): { root: string; stateDir: string } {
  const base = join(tmpdir(), `lma-p2-graph-${process.pid}-${name}-${Date.now()}`);
  __scratchDirs.push(base);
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
        { registry: defaultRegistry(), projectRoot: root },
      ),
    ).toThrow(/plan.json:L4/);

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
        { registry: defaultRegistry(), projectRoot: root },
      ),
    ).toThrow(/privilege downgrade or sibling swap/);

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
        { registry: defaultRegistry(), projectRoot: root },
      ),
    ).toThrow(/privilege downgrade or sibling swap/);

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
        { registry: defaultRegistry(), projectRoot: root },
      ),
    ).toThrow(/unreachable\/disconnected node 'orphan' at \[p\.json:L99\]/);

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
        { registry: defaultRegistry(), projectRoot: root },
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
      provider: scripted(async (inp) => {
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
      }),
    });

    expect(reactOut.status).toBe("succeeded");
    expect(readFileSync(join(root, "out.txt"), "utf8")).toBe("processed:hello-world");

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
      provider: scripted(async () => ({
        proposals: [{ tool: "write_file", args: { path: "config.json", content: '{"ok":true}' } }],
        stopReason: "continue",
        tokensIn: 25,
        tokensOut: 10,
      })),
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
        { id: "r-2", kind: "reason", declaredEffectClass: "file_write" },
        { id: "v-1", kind: "verify", verifier: { verifierKind: "file_hash", path: "f1.txt" } },
        { id: "s-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "r-1", to: "r-2" },
        { from: "r-2", to: "v-1" },
        { from: "v-1", to: "s-1", when: "pass" },
      ],
    };

    const out = await runGraph(db, "c-run", manifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider: scripted(async (turn) => {
        if (turn === 0) {
          return {
            proposals: [
              // 1. Creating f1.txt succeeds (1st distinct file)
              { tool: "write_file", args: { path: "f1.txt", content: "v1" } },
              // 2. Creating f2.txt must be denied by max_files: 1
              { tool: "write_file", args: { path: "f2.txt", content: "v2" } },
            ],
            stopReason: "completed",
          };
        }
        return {
          proposals: [
            // 3. Overwriting existing keep.txt must be denied by no_destructive
            { tool: "write_file", args: { path: "keep.txt", content: "hacked" } },
            // 4. After that denial the later serial write is skipped, not run
            { tool: "write_file", args: { path: "f3.txt", content: "v3" } },
          ],
          stopReason: "completed",
        };
      }),
    });

    expect(out.status).toBe("succeeded");
    expect(readFileSync(join(root, "keep.txt"), "utf8")).toBe("do-not-overwrite");
    expect(readFileSync(join(root, "f1.txt"), "utf8")).toBe("v1");
    expect(readdirSync(root).sort()).toEqual(["f1.txt", "keep.txt"]);
    const deniedReasons = out.events
      .filter((e) => e.kind === "tool.denied")
      .map((e) => JSON.parse(e.payload).reason as string);
    expect(deniedReasons.some((r) => r.includes("no_destructive"))).toBe(true);
    expect(deniedReasons.some((r) => r.includes("max_files"))).toBe(true);
    const skipped = out.events
      .filter((e) => e.kind === "tool.result")
      .map((e) => JSON.parse(e.payload) as Record<string, unknown>)
      .filter((p) => p.reason === "skipped_after_failure");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ tool: "write_file", ok: false });
    expect("approvedEventId" in skipped[0]!).toBe(false);
    expect(out.events.filter((e) => e.kind === "tool.approved")).toHaveLength(1);

    const compacted = compactContext(db, "c-run", "compacted mid-run");
    expect(compacted.pinnedConstraints.length).toBe(1);
    expect(compacted.pinnedConstraints[0].id).toBe("c-safe");
    expect(compacted.modifiedFileHashes.length).toBe(1);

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

  test("BaseNode 12 subclasses, first-party builders (Direct, ReAct, PlanVerifyRepair), ConditionNode branching & RepairNode amendment", async () => {
    const { root, stateDir } = scratch("basenodes-builders");
    writeFileSync(join(root, "in.txt"), "hello-base");
    const db = openLog(":memory:");

    const kinds: GraphManifestSpec["nodes"] = [
      { id: "r1", kind: "retrieve", tool: "read_file", args: { path: "in.txt" } },
      { id: "rs1", kind: "reason", declaredEffectClass: "read" },
      { id: "a1", kind: "act", tool: "write_file", args: { path: "o.txt", content: "ok" } },
      { id: "v1", kind: "verify", verifier: { verifierKind: "noop_read_only" } },
      { id: "rp1", kind: "repair", declaredEffectClass: "file_write" },
      { id: "ak1", kind: "ask", question: "q?" },
      { id: "ck1", kind: "checkpoint", label: "c" },
      { id: "lp1", kind: "loop", declaredEffectClass: "read", maxIterations: 2 },
      { id: "cd1", kind: "condition", condition: { op: "exists", path: "done" } },
      { id: "st1", kind: "stop", stopDisposition: "succeeded" },
    ];
    for (const spec of kinds) {
      const inst = hydrateGraphNode(spec);
      expect(inst).toBeInstanceOf(BaseNode);
      expect(inst.kind).toBe(spec.kind);
    }

    const standInRt = createSealedNodeRuntime({
      runId: "standin",
      nodeId: "sp1",
      nowMs: 1,
      seed: 1,
      stateMap: new Map(),
      getConstraints: () => [],
      dispatchTool: async () => ({ ok: true }),
    });
    const spawnNode = new SpawnNode({ id: "sp1", kind: "spawn" });
    const mergeNode = new MergeNode({ id: "mg1", kind: "merge" });
    expect(spawnNode).toBeInstanceOf(BaseNode);
    expect(mergeNode).toBeInstanceOf(BaseNode);
    await expect(spawnNode.execute({}, standInRt)).rejects.toThrow(/Phase 2/);
    await expect(mergeNode.execute({}, standInRt)).rejects.toThrow(/Phase 2/);
    expect(() =>
      desugarManifest({ id: "sp-bad", version: "1.0.0", entryNodeId: "sp1", nodes: [{ id: "sp1", kind: "spawn" }], edges: [] }, { registry: defaultRegistry(), projectRoot: root }),
    ).toThrow(/Phase 2/);

    const directRead = buildDirectGraph({ id: "dir-r", tool: "read_file", args: { path: "in.txt" } });
    const drOut = await runGraph(db, "dir-read-run", directRead, { mode: "build", projectRoot: root, stateDir });
    expect(drOut.status).toBe("succeeded");
    expect((drOut.state.lastToolOutput as { content?: string }).content).toBe("hello-base");

    const directWrite = buildDirectGraph({
      id: "dir-w",
      tool: "write_file",
      args: { path: "built.txt", content: "v-built" },
    });
    const dwOut = await runGraph(db, "dir-write-run", directWrite, { mode: "build", projectRoot: root, stateDir });
    expect(dwOut.status).toBe("succeeded");
    expect(readFileSync(join(root, "built.txt"), "utf8")).toBe("v-built");

    let rTurn = 0;
    const reactManifest = buildReActGraph({
      id: "react-b",
      tier: "plan",
      declaredEffectClass: "file_write",
      verify: { verifierKind: "file_hash", path: "react-out.txt" },
    });
    const rOut = await runGraph(db, "react-builder-run", reactManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      approvePlan: true,
      provider: scripted(async () => {
        rTurn++;
        return {
          proposals: [{ tool: "write_file", args: { path: "react-out.txt", content: "react-ok" } }],
          stopReason: "completed",
        };
      }),
    });
    expect(rOut.status).toBe("succeeded");
    expect(rTurn).toBe(1);

    const targetPvr = join(root, "pvr.txt");
    const extRoot = join(root, "..", "pvr-ext");
    mkdirSync(extRoot, { recursive: true });
    const pvrManifest = buildPlanVerifyRepairGraph({
      id: "pvr-b",
      tier: "plan",
      steps: [{ tool: "write_file", args: { path: "pvr.txt", content: "initial-wrong" } }],
      verify: {
        verifierKind: "host_hook",
        hookName: "checkPvrContent",
        path: "pvr.txt",
      },
      repairPrompt: "Fix pvr.txt content",
      repairEffectClass: "file_write",
      maxRepairRounds: 2,
    });
    const hooks = new Map([
      [
        "checkPvrContent",
        () => {
          const cur = readFileSync(targetPvr, "utf8");
          return cur === "fixed-pvr"
            ? { passed: true, reason: "content matches fixed-pvr" }
            : { passed: false, reason: `got '${cur}'` };
        },
      ],
    ]);
    let repCalls = 0;
    const pvrPaused = await runGraph(db, "pvr-run", pvrManifest, {
      mode: "build",
      projectRoot: root,
      outsideRootPolicy: { allowedRoots: [extRoot] },
      stateDir,
      approvePlan: true,
      verifierHooks: hooks,
      provider: scripted(async () => {
        repCalls++;
        if (repCalls === 1) {
          return {
            proposals: [{ tool: "write_file", args: { path: join(extRoot, "notes.txt"), content: "note" } }],
            stopReason: "continue",
          };
        }
        return {
          proposals: [{ tool: "write_file", args: { path: "pvr.txt", content: "fixed-pvr" } }],
          stopReason: "completed",
        };
      }),
    });
    expect(pvrPaused.status).toBe("paused");
    expect(pvrPaused.pauseReason).toBe("awaiting-amendment");

    const pvrBeforeEnd = await resumeGraph(db, "pvr-run", {
      mode: "build",
      projectRoot: root,
      outsideRootPolicy: { allowedRoots: [extRoot] },
      stateDir,
      verifierHooks: hooks,
      approveAmendment: true,
      humanApprovalId: "approve-repair-amend",
      provider: scripted(async () => ({
        proposals: [{ tool: "write_file", args: { path: "pvr.txt", content: "fixed-pvr" } }],
        stopReason: "completed",
      })),
    });
    expect(pvrBeforeEnd.status).toBe("paused");
    expect(pvrBeforeEnd.pauseReason).toBe("awaiting-ask");
    const pvrResumed = await resumeGraph(db, "pvr-run", {
      mode: "build",
      projectRoot: root,
      outsideRootPolicy: { allowedRoots: [extRoot] },
      stateDir,
      verifierHooks: hooks,
      humanApprovalId: "ack-ext-notes",
    });
    expect(pvrResumed.status).toBe("succeeded");
    expect(readFileSync(targetPvr, "utf8")).toBe("fixed-pvr");

    const branchManifest: GraphManifestSpec = {
      id: "cond-branch",
      version: "1.0.0",
      entryNodeId: "r-in",
      nodes: [
        { id: "r-in", kind: "retrieve", tool: "read_file", args: { path: "in.txt" } },
        { id: "cond", kind: "condition", condition: { op: "eq", path: "lastToolOutput.content", value: "WRONG" } },
        { id: "w-true", kind: "act", tool: "write_file", args: { path: "branch.txt", content: "TRUE_BRANCH" } },
        { id: "w-false", kind: "act", tool: "write_file", args: { path: "branch.txt", content: "FALSE_BRANCH" } },
        { id: "v-end", kind: "verify", verifier: { verifierKind: "file_hash", path: "branch.txt" } },
        { id: "stop", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "r-in", to: "cond" },
        { from: "cond", to: "w-true", when: "true" },
        { from: "cond", to: "w-false", when: "false" },
        { from: "w-true", to: "v-end" },
        { from: "w-false", to: "v-end" },
        { from: "v-end", to: "stop", when: "pass" },
      ],
    };
    const brOut = await runGraph(db, "cond-branch-run", branchManifest, { mode: "build", projectRoot: root, stateDir });
    expect(brOut.status).toBe("succeeded");
    expect(readFileSync(join(root, "branch.txt"), "utf8")).toBe("FALSE_BRANCH");
  });

  test("§5.1 caps (maxFanout, maxTotalRetry, maxToolsPerTurn, maxIterations) & emitSubgraph amendment with trailing proposals", async () => {
    const { root, stateDir } = scratch("caps-subgraph");
    writeFileSync(join(root, "f.txt"), "seed");
    const db = openLog(":memory:");

    expect(() =>
      desugarManifest(
        {
          id: "fanout-over",
          version: "1.0.0",
          entryNodeId: "s",
          caps: { maxFanout: 1 },
          nodes: [
            { id: "s", kind: "retrieve", tool: "read_file", args: { path: "f.txt" } },
            { id: "a", kind: "stop", stopDisposition: "succeeded" },
            { id: "b", kind: "stop", stopDisposition: "succeeded" },
          ],
          edges: [
            { from: "s", to: "a" },
            { from: "s", to: "b" },
          ],
        },
        { registry: defaultRegistry(), projectRoot: root },
      ),
    ).toThrow(/maxFanout/);

    expect(() =>
      desugarManifest(
        {
          id: "total-retry-over",
          version: "1.0.0",
          entryNodeId: "lp",
          caps: { maxTotalRetry: 3 },
          nodes: [
            { id: "lp", kind: "loop", declaredEffectClass: "read", maxIterations: 5 },
            { id: "st", kind: "stop", stopDisposition: "succeeded" },
          ],
          edges: [{ from: "lp", to: "st" }],
        },
        { registry: defaultRegistry(), projectRoot: root },
      ),
    ).toThrow(/maxTotalRetry/);

    const tooManyToolsManifest: GraphManifestSpec = {
      id: "tools-per-turn",
      version: "1.0.0",
      caps: { maxToolsPerTurn: 1 },
      entryNodeId: "rs",
      nodes: [
        { id: "rs", kind: "reason", declaredEffectClass: "read" },
        { id: "st", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "rs", to: "st" }],
    };
    const mtOut = await runGraph(db, "max-tools-run", tooManyToolsManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider: scripted(async () => ({
        proposals: [
          { tool: "read_file", args: { path: "f.txt" } },
          { tool: "read_file", args: { path: "f.txt" } },
        ],
        stopReason: "completed",
      })),
    });
    expect(mtOut.status).toBe("failed");
    expect(mtOut.reason).toBe("cap_exceeded");
    expect(mtOut.subReason).toBe("max_tools_per_turn");

    const exhaustManifest = buildReActGraph({
      id: "exhaust-lp",
      tier: "direct",
      maxIterations: 2,
      declaredEffectClass: "read",
      planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
    });
    const exOut = await runGraph(db, "loop-exhaust-run", exhaustManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider: scripted(async () => ({ stopReason: "continue", proposals: [{ tool: "read_file", args: { path: "f.txt" } }] })),
    });
    expect(exOut.status).toBe("failed");
    expect(exOut.reason).toBe("cap_exceeded");
    expect(exOut.subReason).toBe("max_iterations_exceeded");

    const parentSubManifest: GraphManifestSpec = {
      id: "parent-sub",
      version: "1.0.0",
      tier: "plan",
      entryNodeId: "rs",
      nodes: [
        {
          id: "rs",
          kind: "reason",
          declaredEffectClass: "read",
          maxSurface: {
            maxNodes: 2,
            maxEdges: 1,
            maxDepth: 2,
            allowedTools: ["read_file"],
            maxEffectClass: "read",
          },
        },
        { id: "vf", kind: "verify", verifier: { verifierKind: "file_hash", path: "after-sub.txt" } },
        { id: "st", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "rs", to: "vf" },
        { from: "vf", to: "st", when: "pass" },
      ],
    };
    const subPause = await runGraph(db, "subgraph-amend-run", parentSubManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      approvePlan: true,
      provider: scripted(async () => ({
        emitSubgraph: {
          id: "child-sub",
          version: "1.0.0",
          entryNodeId: "cw",
          nodes: [
            { id: "cw", kind: "act", tool: "write_file", args: { path: "sub.txt", content: "from-sub" } },
            { id: "cv", kind: "verify", verifier: { verifierKind: "file_hash", path: "sub.txt" } },
          ],
          edges: [{ from: "cw", to: "cv" }],
        },
        proposals: [{ tool: "write_file", args: { path: "after-sub.txt", content: "trailing-prop" } }],
        stopReason: "completed",
      })),
    });
    expect(subPause.status).toBe("paused");
    expect(subPause.pauseReason).toBe("awaiting-amendment");

    const subResumed = await resumeGraph(db, "subgraph-amend-run", {
      mode: "build",
      projectRoot: root,
      stateDir,
      approveAmendment: true,
    });
    expect(subResumed.status).toBe("succeeded");
    expect(readFileSync(join(root, "sub.txt"), "utf8")).toBe("from-sub");
    expect(readFileSync(join(root, "after-sub.txt"), "utf8")).toBe("trailing-prop");
    expect(subResumed.events.some((e) => e.kind === "subgraph.emitted")).toBe(true);
  });

  test("§21.4 real mid-wait pause -> compactContext -> fresh DB resume enforces surviving pinned constraints", async () => {
    const { root, stateDir } = scratch("midwait-compact");
    const dbPath = join(stateDir, "compact.db");
    const db = openLog(dbPath);

    const manifest: GraphManifestSpec = {
      id: "midwait-c",
      version: "1.0.0",
      tier: "plan",
      entryNodeId: "w1",
      constraints: [{ id: "c-mid", noDestructive: true, maxFiles: 1 }],
      nodes: [
        { id: "w1", kind: "act", tool: "write_file", args: { path: "f1.txt", content: "v1" } },
        { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", path: "f1.txt" } },
        { id: "ask1", kind: "ask", question: "Continue?" },
        { id: "lp", kind: "loop", declaredEffectClass: "file_write", maxIterations: 2 },
        { id: "st", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "w1", to: "v1" },
        { from: "v1", to: "ask1", when: "pass" },
        { from: "ask1", to: "lp" },
        { from: "lp", to: "st" },
      ],
    };

    const pOut = await runGraph(db, "midwait-run", manifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      approvePlan: true,
    });
    expect(pOut.status).toBe("paused");
    expect(pOut.pauseReason).toBe("awaiting-ask");

    const compact = compactContext(db, "midwait-run", "compact while paused at ask1");
    expect(compact.pinnedConstraints[0].maxFiles).toBe(1);
    db.close();

    const db2 = openLog(dbPath);
    let turns = 0;
    const resOut = await resumeGraph(db2, "midwait-run", {
      mode: "build",
      projectRoot: root,
      stateDir,
      answer: "go",
      provider: scripted(async () => {
        turns++;
        if (turns === 1) {
          return {
            proposals: [
              // Violates noDestructive (f1.txt exists); the next serial call is then skipped
              { tool: "write_file", args: { path: "f1.txt", content: "clobber" } },
              { tool: "write_file", args: { path: "f2.txt", content: "second-file" } },
            ],
            stopReason: "continue",
          };
        }
        if (turns === 2) {
          return {
            // f2.txt is still the 2nd distinct target, so maxFiles: 1 denies it here
            proposals: [{ tool: "write_file", args: { path: "f2.txt", content: "second-file" } }],
            stopReason: "completed",
          };
        }
        return { stopReason: "completed" };
      }),
    });
    db2.close();
    expect(resOut.status).toBe("succeeded");
    expect(readFileSync(join(root, "f1.txt"), "utf8")).toBe("v1");
    expect(readdirSync(root).sort()).toEqual(["f1.txt"]);
    const denied = resOut.events
      .filter((e) => e.kind === "tool.denied")
      .map((e) => JSON.parse(e.payload).reason as string);
    expect(denied.some((r) => r.includes("no_destructive"))).toBe(true);
    expect(denied.some((r) => r.includes("max_files"))).toBe(true);
    const skipped = resOut.events
      .filter((e) => e.kind === "tool.result")
      .map((e) => JSON.parse(e.payload) as Record<string, unknown>)
      .filter((p) => p.reason === "skipped_after_failure");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ tool: "write_file", ok: false });
  });

  test("emitSubgraph internal pauses (AskNode + outside-root ActNode) unwind cleanly to trailing proposals and parent post-nodes", async () => {
    const { root, stateDir } = scratch("subgraph-stack");
    const extDir = join(root, "..", "ext-sub");
    mkdirSync(extDir, { recursive: true });
    const db = openLog(":memory:");

    const manifest: GraphManifestSpec = {
      id: "sub-stack-parent",
      version: "1.0.0",
      tier: "plan",
      entryNodeId: "reason-emit",
      planEnvelope: { allowedTools: ["write_file"], maxEffectClass: "file_write" },
      nodes: [
        {
          id: "reason-emit",
          kind: "reason",
          declaredEffectClass: "file_write",
          maxSurface: {
            maxNodes: 6,
            maxEdges: 6,
            maxDepth: 2,
            allowedTools: ["write_file"],
            maxEffectClass: "file_write",
            allowOutsideRoot: true,
          },
        },
        { id: "v-parent", kind: "verify", verifier: { verifierKind: "file_hash", path: "after-sub-prop.txt" } },
        { id: "st-parent", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "reason-emit", to: "v-parent" },
        { from: "v-parent", to: "st-parent", when: "pass" },
      ],
    };

    const p1 = await runGraph(db, "sub-stack-1", manifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      approvePlan: true,
      outsideRootPolicy: { allowReads: true, allowedRoots: [extDir] },
      provider: scripted(async () => ({
        stopReason: "continue",
        emitSubgraph: {
          id: "sub-child",
          version: "1.0.0",
          tier: "plan",
          entryNodeId: "child-act",
          nodes: [
            {
              id: "child-act",
              kind: "act",
              tool: "write_file",
              args: { path: join(extDir, "ext-child.txt"), content: "child-ext-ok" },
            },
            {
              id: "v-child-ext",
              kind: "verify",
              verifier: { verifierKind: "file_hash", path: join(extDir, "ext-child.txt") },
            },
            { id: "child-ask", kind: "ask", question: "approve child tail?" },
            { id: "child-write", kind: "act", tool: "write_file", args: { path: "child-tail.txt", content: "tail-ok" } },
            { id: "v-child-tail", kind: "verify", verifier: { verifierKind: "file_hash", path: "child-tail.txt" } },
          ],
          edges: [
            { from: "child-act", to: "v-child-ext" },
            { from: "v-child-ext", to: "child-ask", when: "pass" },
            { from: "child-ask", to: "child-write" },
            { from: "child-write", to: "v-child-tail" },
          ],
        },
        proposals: [{ tool: "write_file", args: { path: "after-sub-prop.txt", content: "trailing-prop" } }],
      })),
    });
    expect(p1.status).toBe("paused");
    expect(p1.pauseReason).toBe("awaiting-amendment");

    const p2 = await resumeGraph(db, "sub-stack-1", {
      mode: "build",
      projectRoot: root,
      stateDir,
      approveAmendment: true,
      humanApprovalId: "app-sub-ext",
      outsideRootPolicy: { allowReads: true, allowedRoots: [extDir] },
    });
    expect(p2.status).toBe("paused");
    expect(p2.pauseReason).toBe("awaiting-ask");
    expect(readFileSync(join(extDir, "ext-child.txt"), "utf8")).toBe("child-ext-ok");

    const p3 = await resumeGraph(db, "sub-stack-1", {
      mode: "build",
      projectRoot: root,
      stateDir,
      answer: "yes-finish-child",
      outsideRootPolicy: { allowReads: true, allowedRoots: [extDir] },
    });
    expect(p3.status).toBe("succeeded");
    expect(readFileSync(join(root, "child-tail.txt"), "utf8")).toBe("tail-ok");
    expect(readFileSync(join(root, "after-sub-prop.txt"), "utf8")).toBe("trailing-prop");
    const emitEv = p3.events.find((e) => e.kind === "subgraph.emitted");
    expect(emitEv).toBeDefined();
    expect((JSON.parse(emitEv!.payload) as { manifestRef?: string }).manifestRef).toBeTruthy();
  });

  test("LoopNode paused at LAST body node advances to next iteration instead of restarting iteration body", async () => {
    const { root, stateDir } = scratch("loop-last-body");
    const db = openLog(":memory:");
    let bodyReasonCalls = 0;

    const manifest: GraphManifestSpec = {
      id: "loop-last-body-m",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "lp",
      nodes: [
        {
          id: "lp",
          kind: "loop",
          maxIterations: 2,
          terminationCondition: { op: "eq", path: "done", value: true },
          bodyEntryNodeId: "b-reason",
          bodyNodes: [
            { id: "b-reason", kind: "reason", declaredEffectClass: "read" },
            { id: "b-ask", kind: "ask", question: "confirm iteration?" },
          ],
          bodyEdges: [{ from: "b-reason", to: "b-ask" }],
        },
        { id: "st", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "lp", to: "st" }],
    };

    // One body reason per iteration, so the call count stands in for the loop iteration.
    const modelHandler = async () => {
      bodyReasonCalls++;
      return {
        proposals: [],
        stopReason: (bodyReasonCalls >= 2 ? "completed" : "continue") as "completed" | "continue",
      };
    };

    const p1 = await runGraph(db, "loop-last-1", manifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider: scripted(modelHandler),
    });
    expect(p1.status).toBe("paused");
    expect(p1.pauseReason).toBe("awaiting-ask");
    expect(bodyReasonCalls).toBe(1);

    const p2 = await resumeGraph(db, "loop-last-1", {
      mode: "build",
      projectRoot: root,
      stateDir,
      answer: "done-iter-0",
      provider: scripted(modelHandler),
    });
    expect(p2.status).toBe("paused");
    expect(p2.pauseReason).toBe("awaiting-ask");
    expect(bodyReasonCalls).toBe(2);

    const p3 = await resumeGraph(db, "loop-last-1", {
      mode: "build",
      projectRoot: root,
      stateDir,
      answer: "done-iter-1",
      provider: scripted(modelHandler),
    });
    expect(p3.status).toBe("succeeded");
    expect(bodyReasonCalls).toBe(2);
    expect(p3.events.filter((e) => e.kind === "ask.resolved").length).toBe(2);
  });
});

const __scratchDirs: string[] = [];
afterAll(() => {
  for (const d of __scratchDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});
