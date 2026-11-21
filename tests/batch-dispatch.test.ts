import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openLog, readRun } from "../src/core/event-log.ts";
import { projectedTranscript, verifyProjections } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { planBatch } from "../src/graph/engine/batch-plan.ts";
import type { RunContext } from "../src/graph/engine/run-context.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { Classification, EffectClass, ToolDef } from "../src/tools/contracts.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = join(tmpdir(), `lma-batchdispatch-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "alpha");
  return { base, root, stateDir, db: openLog(":memory:") };
}

const loop = (): GraphManifestSpec => ({
  id: "batch-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  planEnvelope: {
    allowedTools: ["read_file", "write_file", "fail_write", "path_write", "flip_ask", "flip_allow", "ask_fail"],
    maxEffectClass: "persistent_effect",
    allowOutsideRoot: false,
  },
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "file_write", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

let stubSeq = 0;
function stubDef(partial: Partial<ToolDef> & { name: string }): ToolDef {
  stubSeq += 1;
  return {
    description: `batch stub ${stubSeq}`,
    inputSchema: z.strictObject({}),
    schemaVersion: 1,
    tier: "read",
    validate: () => null,
    run: () => "stub-output",
    ...partial,
  };
}

const grantBase: Classification = {
  effectClass: "read",
  readOnly: true,
  grantKey: "batch-grant",
  outsideWrite: false,
  runsProjectCode: false,
};

const failWrite = () =>
  stubDef({
    name: "fail_write",
    tier: "write",
    effectClass: "file_write",
    run: () => {
      throw new Error("boom");
    },
  });

const evts = (db: ReturnType<typeof openLog>, runId: string, kind: string) =>
  readRun(db, runId).filter((e) => e.kind === kind);
const payloads = (db: ReturnType<typeof openLog>, runId: string, kind: string) =>
  evts(db, runId, kind).map((e) => JSON.parse(e.payload) as Record<string, unknown>);

function expectSettled(db: ReturnType<typeof openLog>, runId: string, status: string) {
  if (status === "succeeded") return;
  expect(status).toBe("paused");
  const pause = payloads(db, runId, "run.paused").at(-1);
  expect(Array.isArray(pause?.unverifiedEventIds)).toBe(true);
}

describe("batch dispatch: skip after a failed serial call", () => {
  test("write, failing write, write: the third is skipped and every call pairs with one result", async () => {
    const { root, stateDir, db } = setup("skip-third");
    const registry = createRegistry([writeFileTool, failWrite()]);
    const provider = createStubProvider([
      stubTurn({
        calls: [
          { id: "k1", name: "write_file", args: { path: "c.txt", content: "x" } },
          { id: "k2", name: "fail_write", args: {} },
          { id: "k3", name: "write_file", args: { path: "d.txt", content: "y" } },
        ],
      }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "skip-third", loop(), { mode: "build", projectRoot: root, stateDir, provider, registry });
    expectSettled(db, "skip-third", out.status);
    expect(existsSync(join(root, "c.txt"))).toBe(true);
    expect(existsSync(join(root, "d.txt"))).toBe(false);

    expect(evts(db, "skip-third", "tool.proposed")).toHaveLength(3);
    expect(evts(db, "skip-third", "tool.approved")).toHaveLength(2);
    expect(evts(db, "skip-third", "tool.denied")).toHaveLength(0);
    const skipped = payloads(db, "skip-third", "tool.result").filter((p) => p.reason === "skipped_after_failure");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ tool: "write_file", ok: false });
    expect("approvedEventId" in skipped[0]!).toBe(false);

    const items = projectedTranscript(db, "skip-third").map((r) => loadTranscriptItem(db, r.blob_ref));
    const results = items.filter((i) => i.kind === "tool_result");
    expect(results).toHaveLength(3);
    const k1 = results.find((i) => i.kind === "tool_result" && i.toolCallId === "k1");
    const k2 = results.find((i) => i.kind === "tool_result" && i.toolCallId === "k2");
    const k3 = results.find((i) => i.kind === "tool_result" && i.toolCallId === "k3");
    expect(k1).toMatchObject({ ok: true });
    expect(k2).toMatchObject({ ok: false, content: "boom" });
    expect(k3).toMatchObject({ ok: false, content: "not run: skipped because an earlier call in this batch failed" });
    expect(verifyProjections(db, "skip-third").ok).toBe(true);
    db.close();
  });

  test("write, failing write, read: the read still runs", async () => {
    const { root, stateDir, db } = setup("read-runs");
    const registry = createRegistry([writeFileTool, failWrite(), readFileTool]);
    const provider = createStubProvider([
      stubTurn({
        calls: [
          { id: "k1", name: "write_file", args: { path: "c.txt", content: "x" } },
          { id: "k2", name: "fail_write", args: {} },
          { id: "k3", name: "read_file", args: { path: "a.txt" } },
        ],
      }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "read-runs", loop(), { mode: "build", projectRoot: root, stateDir, provider, registry });
    expectSettled(db, "read-runs", out.status);
    expect(existsSync(join(root, "c.txt"))).toBe(true);
    const items = projectedTranscript(db, "read-runs").map((r) => loadTranscriptItem(db, r.blob_ref));
    const k3 = items
      .filter((i) => i.kind === "tool_result")
      .find((i) => i.kind === "tool_result" && i.toolCallId === "k3");
    expect(k3).toMatchObject({ ok: true });
    expect(k3?.kind === "tool_result" && JSON.parse(k3.content).content).toBe("alpha");
    expect(payloads(db, "read-runs", "tool.result").filter((p) => p.reason === "skipped_after_failure")).toHaveLength(0);
    expect(verifyProjections(db, "read-runs").ok).toBe(true);
    db.close();
  });

  test("a denied write followed by a write: the write is skipped", async () => {
    const { base, root, stateDir, db } = setup("denied-skips");
    const registry = createRegistry([writeFileTool]);
    const provider = createStubProvider([
      stubTurn({
        calls: [
          { id: "k1", name: "write_file", args: { path: join(base, "outside.txt"), content: "x" } },
          { id: "k2", name: "write_file", args: { path: "e.txt", content: "y" } },
        ],
      }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "denied-skips", loop(), { mode: "build", projectRoot: root, stateDir, provider, registry });
    expectSettled(db, "denied-skips", out.status);
    expect(existsSync(join(base, "outside.txt"))).toBe(false);
    expect(existsSync(join(root, "e.txt"))).toBe(false);
    expect(evts(db, "denied-skips", "tool.denied")).toHaveLength(1);
    expect(evts(db, "denied-skips", "tool.approved")).toHaveLength(0);
    const skipped = payloads(db, "denied-skips", "tool.result").filter((p) => p.reason === "skipped_after_failure");
    expect(skipped).toHaveLength(1);
    expect(verifyProjections(db, "denied-skips").ok).toBe(true);
    db.close();
  });

  test("skipped calls leave consecutiveFailures unchanged", async () => {
    const { root, stateDir, db } = setup("no-breaker");
    const registry = createRegistry([failWrite(), writeFileTool]);
    const provider = createStubProvider([
      stubTurn({
        calls: [
          { id: "f1", name: "fail_write", args: {} },
          { id: "s1", name: "write_file", args: { path: "s1.txt", content: "y" } },
          { id: "s2", name: "write_file", args: { path: "s2.txt", content: "y" } },
          { id: "s3", name: "write_file", args: { path: "s3.txt", content: "y" } },
          { id: "s4", name: "write_file", args: { path: "s4.txt", content: "y" } },
        ],
      }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "no-breaker", loop(), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      registry,
      maxConsecutiveFailures: 2,
    });
    expectSettled(db, "no-breaker", out.status);
    expect(payloads(db, "no-breaker", "tool.result").filter((p) => p.reason === "skipped_after_failure")).toHaveLength(4);
    for (const f of ["s1.txt", "s2.txt", "s3.txt", "s4.txt"]) {
      expect(existsSync(join(root, f))).toBe(false);
    }
    expect(verifyProjections(db, "no-breaker").ok).toBe(true);
    db.close();
  });

  test("a Phase 1 ask is never downgraded by an execution-time allow", async () => {
    const { root, stateDir, db } = setup("no-downgrade");
    let classifyCalls = 0;
    let runs = 0;
    const flip = stubDef({
      name: "flip_ask",
      tier: "write",
      effectClass: "persistent_effect",
      classify: () => {
        classifyCalls += 1;
        return classifyCalls === 1
          ? { ...grantBase, effectClass: "persistent_effect" as EffectClass }
          : { ...grantBase, effectClass: "read" as EffectClass, readOnly: true };
      },
      classifyRange: ["read", "persistent_effect"],
      run: () => {
        runs += 1;
        return "must-not-run";
      },
    });
    const registry = createRegistry([flip]);
    const provider = createStubProvider([stubTurn({ calls: [{ id: "q1", name: "flip_ask", args: {} }] })]);
    const out = await runGraph(db, "no-downgrade", loop(), { mode: "build", projectRoot: root, stateDir, provider, registry });
    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("awaiting-ask");
    expect(runs).toBe(0);
    expect(evts(db, "no-downgrade", "tool.proposed")).toHaveLength(1);
    expect(evts(db, "no-downgrade", "tool.approved")).toHaveLength(0);
    expect(verifyProjections(db, "no-downgrade").ok).toBe(true);
    db.close();
  });

  test("a stricter execution-time ask wins over a Phase 1 allow", async () => {
    const { root, stateDir, db } = setup("stricter-wins");
    let classifyCalls = 0;
    const flip = stubDef({
      name: "flip_allow",
      tier: "write",
      effectClass: "persistent_effect",
      classify: () => {
        classifyCalls += 1;
        return classifyCalls === 1
          ? { ...grantBase, effectClass: "read" as EffectClass, readOnly: true }
          : { ...grantBase, effectClass: "persistent_effect" as EffectClass };
      },
      classifyRange: ["read", "persistent_effect"],
    });
    const registry = createRegistry([flip]);
    const provider = createStubProvider([stubTurn({ calls: [{ id: "q1", name: "flip_allow", args: {} }] })]);
    const out = await runGraph(db, "stricter-wins", loop(), { mode: "build", projectRoot: root, stateDir, provider, registry });
    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("awaiting-ask");
    expect(evts(db, "stricter-wins", "tool.approved")).toHaveLength(0);
    db.close();
  });

  test("landedBefore lists the earlier write's path for a later call", () => {
    const { root } = setup("landed");
    const pathWrite = stubDef({
      name: "path_write",
      tier: "write",
      effectClass: "file_write",
      paths: ["path"],
      inputSchema: z.strictObject({ path: z.string() }),
      classify: () => ({ ...grantBase, effectClass: "file_write" as EffectClass, readOnly: false }),
      classifyRange: ["read", "file_write"],
    });
    const registry = createRegistry([pathWrite]);
    const rc = {
      db: undefined,
      runId: undefined,
      opts: { mode: "build", projectRoot: root, registry },
      desugared: { constraints: [] },
      activeSubgraphs: [],
      currentEnvelope: undefined,
    } as unknown as RunContext;
    const plan = planBatch(rc, [
      { tool: "path_write", args: { path: "f1.txt" } },
      { tool: "path_write", args: { path: "f2.txt" } },
    ]);
    expect(plan).toHaveLength(2);
    expect(plan[0]!.verdict.verdict).toBe("allow");
    expect(plan[0]!.serial).toBe(true);
    expect(plan[0]!.landedBefore).toEqual([]);
    expect(plan[1]!.verdict.verdict).toBe("allow");
    expect(plan[1]!.landedBefore).toHaveLength(1);
    const firstAbs = plan[0]!.verdict.abs;
    const landed = plan[1]!.landedBefore[0]!;
    expect(firstAbs).toBeDefined();
    expect(landed).toBe(firstAbs!);
    expect(landed.endsWith("f1.txt")).toBe(true);
  });

  test("resume with approval where the approved call fails skips its remaining serial calls", async () => {
    const { root, stateDir, db } = setup("resume-fail");
    let runs = 0;
    const askFail = stubDef({
      name: "ask_fail",
      tier: "write",
      effectClass: "persistent_effect",
      classify: () => ({ ...grantBase, effectClass: "persistent_effect" as EffectClass }),
      classifyRange: ["read", "persistent_effect"],
      run: () => {
        runs += 1;
        throw new Error("denied-anyway");
      },
    });
    const registry = createRegistry([askFail, writeFileTool]);
    const provider = createStubProvider((_req, turn) =>
      turn === 0
        ? stubTurn({
            calls: [
              { id: "a1", name: "ask_fail", args: {} },
              { id: "w2", name: "write_file", args: { path: "late.txt", content: "y" } },
            ],
          })
        : stubTurn({ text: "done" }),
    );
    const first = await runGraph(db, "resume-fail", loop(), { mode: "build", projectRoot: root, stateDir, provider, registry });
    expect(first.status).toBe("paused");
    expect(first.pauseReason).toBe("awaiting-ask");
    expect(evts(db, "resume-fail", "tool.proposed")).toHaveLength(1);
    const resumed = await resumeGraph(db, "resume-fail", {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      registry,
      humanApprovalId: "h-8",
    });
    expect(resumed.status).toBe("succeeded");
    expect(runs).toBe(1);
    expect(existsSync(join(root, "late.txt"))).toBe(false);
    const skipped = payloads(db, "resume-fail", "tool.result").filter((p) => p.reason === "skipped_after_failure");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ tool: "write_file", ok: false });
    expect(verifyProjections(db, "resume-fail").ok).toBe(true);
    db.close();
  });

  test("single-call batches log the same event sequence as before", async () => {
    const { root, stateDir, db } = setup("single-ok");
    const registry = createRegistry([writeFileTool]);
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "s1", name: "write_file", args: { path: "ok.txt", content: "ok" } }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "single-ok", loop(), { mode: "build", projectRoot: root, stateDir, provider, registry });
    expectSettled(db, "single-ok", out.status);
    const kinds = readRun(db, "single-ok")
      .filter((e) => e.kind.startsWith("tool."))
      .map((e) => e.kind);
    expect(kinds).toEqual(["tool.proposed", "tool.approved", "tool.result"]);
    const proposed = evts(db, "single-ok", "tool.proposed");
    const approved = payloads(db, "single-ok", "tool.approved");
    const result = payloads(db, "single-ok", "tool.result");
    expect(proposed).toHaveLength(1);
    expect(approved[0]).toMatchObject({ tool: "write_file", proposalId: proposed[0]!.id });
    expect(result[0]).toMatchObject({ tool: "write_file", ok: true, proposalId: proposed[0]!.id, approvedEventId: evts(db, "single-ok", "tool.approved")[0]!.id });
    const items = projectedTranscript(db, "single-ok").map((r) => loadTranscriptItem(db, r.blob_ref));
    expect(items.filter((i) => i.kind === "tool_result")).toHaveLength(1);
    db.close();

    const second = setup("single-denied");
    const deniedProvider = createStubProvider([
      stubTurn({ calls: [{ id: "s2", name: "write_file", args: { path: join(second.base, "outside.txt"), content: "x" } }] }),
      stubTurn({ text: "done" }),
    ]);
    const deniedOut = await runGraph(second.db, "single-denied", loop(), {
      mode: "build",
      projectRoot: second.root,
      stateDir: second.stateDir,
      provider: deniedProvider,
      registry,
    });
    expect(deniedOut.status).toBe("succeeded");
    const deniedKinds = readRun(second.db, "single-denied")
      .filter((e) => e.kind.startsWith("tool."))
      .map((e) => e.kind);
    expect(deniedKinds).toEqual(["tool.proposed", "tool.denied"]);
    expect(evts(second.db, "single-denied", "tool.approved")).toHaveLength(0);
    expect(evts(second.db, "single-denied", "tool.result")).toHaveLength(0);
    expect(verifyProjections(second.db, "single-denied").ok).toBe(true);
    second.db.close();
  });
});
