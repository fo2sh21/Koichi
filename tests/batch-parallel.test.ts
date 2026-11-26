import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openLog, readRun } from "../src/core/event-log.ts";
import { projectedTranscript, verifyProjections } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { runGraph } from "../src/graph/executor.ts";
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
  const base = join(tmpdir(), `lma-batchparallel-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "alpha");
  return { base, root, stateDir, db: openLog(":memory:") };
}

const loop = (allowedTools: readonly string[]): GraphManifestSpec => ({
  id: "batch-parallel-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  planEnvelope: {
    allowedTools: [...allowedTools],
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
    description: `parallel stub ${stubSeq}`,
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
  grantKey: "parallel-grant",
  outsideWrite: false,
  runsProjectCode: false,
};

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

describe("batch parallel: adjacent reads overlap, bookkeeping stays sequential", () => {
  test("two reads overlap while events and transcript stay in batch order", async () => {
    const { root, stateDir, db } = setup("overlap");
    let releaseA!: (v: unknown) => void;
    const gate = new Promise<unknown>((resolve) => {
      releaseA = resolve;
    });
    let bRan = false;
    const readA = stubDef({ name: "read_a", run: () => gate });
    const readB = stubDef({
      name: "read_b",
      run: () => {
        bRan = true;
        releaseA("b");
        return "B-out";
      },
    });
    const registry = createRegistry([readA, readB]);
    const provider = createStubProvider([
      stubTurn({
        calls: [
          { id: "a1", name: "read_a", args: {} },
          { id: "b1", name: "read_b", args: {} },
        ],
      }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "overlap", loop(["read_a", "read_b"]), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      registry,
      inactivityWatchdogMs: 2000,
    });
    expect(out.status).toBe("succeeded");
    expect(bRan).toBe(true);
    const kinds = readRun(db, "overlap")
      .filter((e) => e.kind.startsWith("tool."))
      .map((e) => e.kind);
    expect(kinds).toEqual([
      "tool.proposed",
      "tool.approved",
      "tool.result",
      "tool.proposed",
      "tool.approved",
      "tool.result",
    ]);
    expect(payloads(db, "overlap", "tool.proposed").map((p) => p.tool)).toEqual(["read_a", "read_b"]);
    expect(payloads(db, "overlap", "tool.approved").map((p) => p.tool)).toEqual(["read_a", "read_b"]);
    expect(payloads(db, "overlap", "tool.result").map((p) => p.tool)).toEqual(["read_a", "read_b"]);
    const items = projectedTranscript(db, "overlap").map((r) => loadTranscriptItem(db, r.blob_ref));
    const results = items.filter((i) => i.kind === "tool_result");
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ toolCallId: "a1", ok: true });
    expect(results[1]).toMatchObject({ toolCallId: "b1", ok: true });
    expect(verifyProjections(db, "overlap").ok).toBe(true);
    db.close();
  });

  test("a read group after a write sees the write", async () => {
    const { root, stateDir, db } = setup("write-read");
    writeFileSync(join(root, "x.txt"), "zero");
    const registry = createRegistry([writeFileTool, readFileTool]);
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "r0", name: "read_file", args: { path: "x.txt" } }] }),
      stubTurn({
        calls: [
          { id: "w1", name: "write_file", args: { path: "x.txt", content: "one" } },
          { id: "r1", name: "read_file", args: { path: "x.txt" } },
          { id: "r2", name: "read_file", args: { path: "x.txt" } },
          { id: "w2", name: "write_file", args: { path: "x.txt", content: "two" } },
        ],
      }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "write-read", loop(["read_file", "write_file"]), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      registry,
    });
    expectSettled(db, "write-read", out.status);
    const items = projectedTranscript(db, "write-read").map((r) => loadTranscriptItem(db, r.blob_ref));
    const byId = new Map(
      items.filter((i) => i.kind === "tool_result").map((i) => [i.kind === "tool_result" ? i.toolCallId : "", i]),
    );
    for (const id of ["r1", "r2"]) {
      const item = byId.get(id);
      expect(item).toMatchObject({ ok: true });
      expect(item?.kind === "tool_result" ? JSON.parse(item.content).content : null).toBe("one");
    }
    expect(readFileSync(join(root, "x.txt"), "utf8")).toBe("two");
    expect(verifyProjections(db, "write-read").ok).toBe(true);
    db.close();
  });

  test("a stricter execution-time verdict discards the early run", async () => {
    const { root, stateDir, db } = setup("discard");
    let classifyCalls = 0;
    let runs = 0;
    const flip = stubDef({
      name: "flip_read",
      classify: () => {
        classifyCalls += 1;
        return classifyCalls <= 2
          ? { ...grantBase, effectClass: "read" as EffectClass }
          : { ...grantBase, effectClass: "file_write" as EffectClass, readOnly: false };
      },
      classifyRange: ["read"],
      run: () => {
        runs += 1;
        return "flip-out";
      },
    });
    const plain = stubDef({ name: "plain_read", run: () => "plain-out" });
    const registry = createRegistry([flip, plain]);
    const provider = createStubProvider([
      stubTurn({
        calls: [
          { id: "f1", name: "flip_read", args: {} },
          { id: "p1", name: "plain_read", args: {} },
        ],
      }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "discard", loop(["flip_read", "plain_read"]), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      registry,
    });
    expectSettled(db, "discard", out.status);
    expect(runs).toBe(1);
    expect(evts(db, "discard", "tool.denied")).toHaveLength(1);
    expect(payloads(db, "discard", "tool.denied")[0]).toMatchObject({ tool: "flip_read" });
    expect(evts(db, "discard", "tool.approved")).toHaveLength(1);
    expect(payloads(db, "discard", "tool.approved")[0]).toMatchObject({ tool: "plain_read" });
    expect(payloads(db, "discard", "tool.result").map((p) => p.tool)).toEqual(["plain_read"]);
    const items = projectedTranscript(db, "discard").map((r) => loadTranscriptItem(db, r.blob_ref));
    const results = items.filter((i) => i.kind === "tool_result");
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ toolCallId: "f1", ok: false });
    expect(results[1]).toMatchObject({ toolCallId: "p1", ok: true });
    expect(verifyProjections(db, "discard").ok).toBe(true);
    db.close();
  });

  test("an early stop drops later group members silently", async () => {
    const { root, stateDir, db } = setup("early-stop");
    const boom = stubDef({
      name: "boom_read",
      run: () => {
        throw new Error("boom");
      },
    });
    const late = stubDef({
      name: "late_read",
      run: () => {
        throw new Error("late-boom");
      },
    });
    const registry = createRegistry([boom, late]);
    const provider = createStubProvider([
      stubTurn({
        calls: [
          { id: "e1", name: "boom_read", args: {} },
          { id: "e2", name: "late_read", args: {} },
        ],
      }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "early-stop", loop(["boom_read", "late_read"]), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      registry,
      maxConsecutiveFailures: 1,
    });
    expect(out.status).toBe("paused");
    await new Promise((r) => setTimeout(r, 50));
    expect(payloads(db, "early-stop", "tool.proposed").map((p) => p.tool)).toEqual(["boom_read"]);
    expect(payloads(db, "early-stop", "tool.result").map((p) => p.tool)).toEqual(["boom_read"]);
    expect(payloads(db, "early-stop", "tool.result")[0]).toMatchObject({ ok: false });
    expect(evts(db, "early-stop", "tool.denied")).toHaveLength(0);
    expect(verifyProjections(db, "early-stop").ok).toBe(true);
    db.close();
  });

  test("three reads keep the exact tool event sequence", async () => {
    const { root, stateDir, db } = setup("three-reads");
    expect(existsSync(join(root, "a.txt"))).toBe(true);
    const registry = createRegistry([readFileTool]);
    const provider = createStubProvider([
      stubTurn({
        calls: [
          { id: "t1", name: "read_file", args: { path: "a.txt" } },
          { id: "t2", name: "read_file", args: { path: "a.txt" } },
          { id: "t3", name: "read_file", args: { path: "a.txt" } },
        ],
      }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "three-reads", loop(["read_file"]), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      registry,
    });
    expectSettled(db, "three-reads", out.status);
    const kinds = readRun(db, "three-reads")
      .filter((e) => e.kind.startsWith("tool."))
      .map((e) => e.kind);
    expect(kinds).toEqual([
      "tool.proposed",
      "tool.approved",
      "tool.result",
      "tool.proposed",
      "tool.approved",
      "tool.result",
      "tool.proposed",
      "tool.approved",
      "tool.result",
    ]);
    const proposed = evts(db, "three-reads", "tool.proposed");
    const approved = payloads(db, "three-reads", "tool.approved");
    const results = payloads(db, "three-reads", "tool.result");
    expect(proposed).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      expect(approved[i]).toMatchObject({
        tool: "read_file",
        proposalId: proposed[i]!.id,
        tier: "read",
        effectClass: "read",
        reversibility: "reversible",
        humanApprovalId: null,
      });
      expect(typeof approved[i]!.absHash).toBe("string");
      const approvedEv = evts(db, "three-reads", "tool.approved")[i]!;
      expect(results[i]).toMatchObject({
        tool: "read_file",
        ok: true,
        proposalId: proposed[i]!.id,
        approvedEventId: approvedEv.id,
      });
    }
    const items = projectedTranscript(db, "three-reads").map((r) => loadTranscriptItem(db, r.blob_ref));
    const toolResults = items.filter((i) => i.kind === "tool_result");
    expect(toolResults.map((i) => (i.kind === "tool_result" ? i.toolCallId : ""))).toEqual(["t1", "t2", "t3"]);
    for (const r of toolResults) {
      expect(r.kind === "tool_result" ? JSON.parse(r.content).content : null).toBe("alpha");
    }
    expect(verifyProjections(db, "three-reads").ok).toBe(true);
    db.close();
  });
});
