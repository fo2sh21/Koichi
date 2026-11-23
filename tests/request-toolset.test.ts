import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDbBlob } from "../src/core/db-blobs.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { readManifest } from "../src/core/state-dir.ts";
import { compilePrefix } from "../src/context/compiler.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import type { PersistedGraphState } from "../src/graph/engine/types.ts";
import { findLatestPlanStateRef } from "../src/graph/engine/resume.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { auditRun, replayRun } from "../src/runtime/cli.ts";
import { askUserTool } from "../src/tools/ask_user.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { requestToolsetTool } from "../src/tools/request_toolset.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch() {
  const base = mkdtempSync(join(tmpdir(), "lma-toolset-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function loop(tier: "direct" | "auto" = "direct"): GraphManifestSpec {
  return {
    id: "toolset-loop",
    version: "1.0.0",
    tier,
    planEnvelope: {
      allowedTools: ["request_toolset", "ask_user"],
      maxEffectClass: "self_config",
      allowOutsideRoot: false,
    },
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

const profile = { ...OPENCODE_GO, passBack: "none" as const };
const registry = createRegistry([requestToolsetTool, askUserTool]);
const deniedReasons = (db: ReturnType<typeof openLog>, runId: string): string[] =>
  readRun(db, runId)
    .filter((e) => e.kind === "tool.denied")
    .map((e) => (JSON.parse(e.payload) as { reason: string }).reason);
const modelPrefixRefs = (db: ReturnType<typeof openLog>, runId: string): string[] =>
  readRun(db, runId)
    .filter((e) => e.kind === "model.request")
    .map((e) => (JSON.parse(e.payload) as { prefixRef: string }).prefixRef);

function expectedPrefixBytes(root: string): string {
  const desugared = desugarManifest(loop(), { projectRoot: root, registry });
  return compilePrefix(registry, {
    contract: {
      tier: desugared.tier,
      allowedTools: [...desugared.planEnvelope.allowedTools],
      maxEffectClass: desugared.planEnvelope.maxEffectClass,
      allowOutsideRoot: desugared.planEnvelope.allowOutsideRoot === true,
      ...(desugared.caps.maxLoopIterations !== undefined ? { maxLoopIterations: desugared.caps.maxLoopIterations } : {}),
      maxToolsPerTurn: desugared.caps.maxToolsPerTurn,
    },
  });
}

describe("request_toolset", () => {
  test("queue, swap with compaction skip, re-pinned prefix, persisted state, audit and replay pass", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider((req, turn) => {
      if (turn === 0) {
        return stubTurn({ calls: [{ id: "c1", name: "request_toolset", args: { name: "web-test", reason: "need a browser" } }] });
      }
      if (turn === 1) {
        return stubTurn({ calls: [{ id: "a1", name: "ask_user", args: { question: "go?" } }] });
      }
      return stubTurn({ text: "done" });
    });
    const baseOpts = { mode: "build" as const, projectRoot: root, stateDir, provider, profile, registry };
    const first = await runGraph(db, "ts-swap", loop(), { ...baseOpts, approvePlan: true });
    expect(first.status).toBe("paused");
    const ref1 = findLatestPlanStateRef(db, "ts-swap");
    const saved1 = readManifest<PersistedGraphState>(stateDir, ref1!);
    expect(saved1.cursor.pendingProposal?.tool).toBe("request_toolset");
    expect(saved1.pendingToolsets).toBeUndefined();
    const approved1 = await resumeGraph(db, "ts-swap", { ...baseOpts, humanApprovalId: "h1" });
    expect(approved1.status).toBe("paused");
    const ref = findLatestPlanStateRef(db, "ts-swap");
    const saved = readManifest<PersistedGraphState>(stateDir, ref!);
    expect(saved.cursor.pendingProposal?.tool).toBe("ask_user");
    expect(saved.activeToolsets).toEqual(["web-test"]);
    expect(saved.pendingToolsets).toBeUndefined();
    expect(saved.prefixRef).toBeDefined();
    const events = readRun(db, "ts-swap");
    expect(events.some((e) => e.kind === "governor.compacted")).toBe(false);
    const swapped = events
      .filter((e) => e.kind === "toolset.swapped")
      .map((e) => JSON.parse(e.payload) as { toolsets: string[]; prefixRef: string; previousPrefixRef: string });
    expect(swapped.length).toBe(1);
    expect(swapped[0]!.toolsets).toEqual(["web-test"]);
    const refs = modelPrefixRefs(db, "ts-swap");
    expect(refs.length).toBe(2);
    expect(swapped[0]!.previousPrefixRef).toBe(refs[0]);
    expect(swapped[0]!.prefixRef).toBe(refs[1]);
    expect(saved.prefixRef).toBe(refs[1]);
    expect(refs[1]).not.toBe(refs[0]);
    const oldBytes = readDbBlob(db, refs[0]!).toString("utf8");
    expect(oldBytes).toBe(expectedPrefixBytes(root));
    expect(oldBytes.includes("Active toolsets")).toBe(false);
    const newBytes = readDbBlob(db, refs[1]!).toString("utf8");
    expect(newBytes).toContain("Active toolsets: web-test");
    const final = await resumeGraph(db, "ts-swap", { ...baseOpts, answer: "yes" });
    expect(final.status).toBe("succeeded");
    const refsAfter = modelPrefixRefs(db, "ts-swap");
    expect(refsAfter.length).toBe(3);
    expect(refsAfter[2]).toBe(refs[1]);
    const audit = auditRun(db, "ts-swap", stateDir, registry);
    expect(audit.findings).toEqual([]);
    expect(audit.ok).toBe(true);
    const replay = replayRun(db, "ts-swap");
    expect(replay.status).toBe("succeeded");
    expect(replay.timeline.some((t) => t.kind === "toolset.swapped")).toBe(true);
    db.close();
  });

  test("allow-all approves without asking", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider((req, turn) =>
      turn === 0
        ? stubTurn({ calls: [{ id: "c1", name: "request_toolset", args: { name: "web-test", reason: "need a browser" } }] })
        : stubTurn({ text: "done" }),
    );
    const baseOpts = { mode: "build" as const, projectRoot: root, stateDir, provider, profile, registry, approvePlan: true, alwaysAllow: true };
    const out = await runGraph(db, "ts-allow", loop(), baseOpts);
    expect(out.status).toBe("paused");
    const final = await resumeGraph(db, "ts-allow", { ...baseOpts, humanApprovalId: "h1" });
    expect(final.status).toBe("succeeded");
    expect(provider.requests.length).toBe(2);
    const approved = readRun(db, "ts-allow")
      .filter((e) => e.kind === "tool.approved")
      .map((e) => JSON.parse(e.payload) as { tool: string; tier: string; effectClass: string; autoApprovedBy?: string });
    expect(approved.length).toBe(1);
    expect(approved[0]).toMatchObject({ tool: "request_toolset", tier: "config", effectClass: "self_config" });
    expect(typeof approved[0]!.autoApprovedBy).toBe("string");
    db.close();
  });

  test("plan mode denies request_toolset", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "c1", name: "request_toolset", args: { name: "web-test", reason: "need a browser" } }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "ts-plan", loop(), {
      mode: "plan", projectRoot: root, stateDir, provider, profile, registry, approvePlan: true,
    });
    expect(out.status).toBe("succeeded");
    expect(deniedReasons(db, "ts-plan")).toEqual(["request_toolset is not read-tier (plan mode)"]);
    db.close();
  });

  test("auto tier approves the swap like allow-all, then ends done_unverified", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "c1", name: "request_toolset", args: { name: "web-test", reason: "need a browser" } }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "ts-auto", loop("auto"), {
      mode: "build", projectRoot: root, stateDir, provider, profile, registry, approvePlan: true,
    });
    expect(out.status).toBe("done_unverified");
    expect(out.reason).toBe("unverified_effect");
    expect(deniedReasons(db, "ts-auto")).toEqual([]);
    const approved = readRun(db, "ts-auto")
      .filter((e) => e.kind === "tool.approved")
      .map((e) => JSON.parse(e.payload) as { tool: string; effectClass: string; autoApprovedBy?: string });
    expect(approved.length).toBe(1);
    expect(approved[0]).toMatchObject({ tool: "request_toolset", effectClass: "self_config", autoApprovedBy: "auto-tier" });
    db.close();
  });

  test("an unknown toolset name is a validation error", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "c1", name: "request_toolset", args: { name: "nope", reason: "typo" } }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "ts-unknown", loop(), {
      mode: "build", projectRoot: root, stateDir, provider, profile, registry, approvePlan: true,
    });
    expect(out.status).toBe("succeeded");
    const denied = deniedReasons(db, "ts-unknown");
    expect(denied.length).toBe(1);
    expect(denied[0]).toContain("unknown toolset");
    expect(denied[0]).toContain("web-test");
    db.close();
  });

  test("a second request for an active toolset is a validation error", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider((req, turn) => {
      if (turn === 0 || turn === 1) {
        return stubTurn({ calls: [{ id: `c${turn}`, name: "request_toolset", args: { name: "web-test", reason: "again" } }] });
      }
      return stubTurn({ text: "done" });
    });
    const baseOpts = { mode: "build" as const, projectRoot: root, stateDir, provider, profile, registry };
    const first = await runGraph(db, "ts-twice", loop(), { ...baseOpts, approvePlan: true });
    expect(first.status).toBe("paused");
    const resumed = await resumeGraph(db, "ts-twice", { ...baseOpts, humanApprovalId: "h1" });
    expect(resumed.status).toBe("succeeded");
    const denied = deniedReasons(db, "ts-twice");
    expect(denied).toEqual(['toolset "web-test" is already active (known toolsets: web-test)']);
    db.close();
  });

  test("a run without request_toolset keeps byte-identical prefixes", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider([stubTurn({ text: "done" })]);
    const out = await runGraph(db, "ts-plain", loop(), {
      mode: "build", projectRoot: root, stateDir, provider, profile, registry, approvePlan: true,
    });
    expect(out.status).toBe("succeeded");
    const refs = modelPrefixRefs(db, "ts-plain");
    expect(refs.length).toBe(1);
    const bytes = readDbBlob(db, refs[0]!).toString("utf8");
    expect(bytes).toBe(expectedPrefixBytes(root));
    expect(bytes.includes("Active toolsets")).toBe(false);
    db.close();
  });

  test("run returns accepted and validate lists known toolsets", () => {
    const out = requestToolsetTool.run({ name: "web-test", reason: "r" }, { projectRoot: "/tmp" });
    expect(out).toEqual({ accepted: true, toolset: "web-test", appliesAt: "next model turn, after compaction" });
    expect(requestToolsetTool.validate({ name: "nope", reason: "r" }, "/tmp")).toContain("web-test");
  });
});
