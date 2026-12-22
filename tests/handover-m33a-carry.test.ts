import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { projectedTranscript, verifyProjections } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { replayRun } from "../src/runtime/cli.ts";
import { askUserTool } from "../src/tools/ask_user.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { requestToolsetTool } from "../src/tools/request_toolset.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { scripted } from "./scripted-provider.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(prefix: string): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function loopManifest(id: string, allowOutsideRoot = false): GraphManifestSpec {
  return {
    id,
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    planEnvelope: { allowedTools: ["read_file", "write_file"], maxEffectClass: "persistent_effect", allowOutsideRoot },
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "file_write", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

const rwRegistry = createRegistry([readFileTool, writeFileTool]);
const prefixRefs = (db: ReturnType<typeof openLog>, runId: string): string[] =>
  readRun(db, runId)
    .filter((e) => e.kind === "model.request")
    .map((e) => (JSON.parse(e.payload) as { prefixRef: string }).prefixRef);
function handoverPayload(db: ReturnType<typeof openLog>, runId: string): Record<string, unknown> {
  const ev = readRun(db, runId).find((e) => e.kind === "session.handover");
  expect(ev).toBeDefined();
  return JSON.parse(ev!.payload) as Record<string, unknown>;
}

describe("handover follow-ups: provenance, grants, toolsets, old logs", () => {
  test("5. provenance: a project_file row keeps its source in the next turn", async () => {
    const { root, stateDir } = scratch("lma-m33a-prov-");
    writeFileSync(join(root, "AGENTS.md"), "follow the rules");
    const db = openLog(":memory:");
    const opts = { mode: "build" as const, projectRoot: root, stateDir };
    try {
      const first = await runGraph(db, "prov-1", loopManifest("prov-1"), {
        ...opts,
        provider: scripted([
          { finalAnswer: "first", stopReason: "continue" },
          { finalAnswer: "done", stopReason: "completed" },
        ]),
      });
      expect(first.status).toBe("succeeded");
      const before = projectedTranscript(db, "prov-1")
        .map((r) => ({ source: r.source, item: loadTranscriptItem(db, r.blob_ref) }))
        .filter((r) => r.source === "project_file");
      expect(before.length).toBeGreaterThan(0);
      expect(String((before[0]!.item as { content: string }).content)).toContain("follow the rules");
      const second = await runGraph(db, "prov-2", loopManifest("prov-2"), {
        ...opts,
        provider: scripted([{ finalAnswer: "done", stopReason: "completed" }]),
        handover: { fromRunId: "prov-1" },
      });
      expect(second.status).toBe("succeeded");
      const after = projectedTranscript(db, "prov-2")
        .map((r) => ({ source: r.source, item: loadTranscriptItem(db, r.blob_ref) }))
        .filter((r) => r.source === "project_file");
      expect(after.length).toBeGreaterThan(0);
      expect(after.some((r) => String((r.item as { content: string }).content).includes("follow the rules"))).toBe(true);
      expect(after.some((r) => String((r.item as { toolCallId: string }).toolCallId).startsWith("hfile"))).toBe(true);
      const kinds = projectedTranscript(db, "prov-2").map((r) => loadTranscriptItem(db, r.blob_ref).kind);
      expect(kinds).not.toContain("summary");
      expect(verifyProjections(db, "prov-2").ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test("6. run grants do not cross: a turn 1 run grant asks again in turn 2", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-m33a-grant-"));
    dirs.push(base);
    const root = join(base, "proj");
    const ext = join(base, "ext");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(ext, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const db = openLog(":memory:");
    const args = { path: join(ext, "a.txt"), content: "a" };
    const common = {
      mode: "build" as const,
      projectRoot: root,
      outsideRootPolicy: { allowedRoots: [ext] },
      stateDir,
      registry: rwRegistry,
    };
    try {
      const firstProvider = scripted([
        { proposals: [{ tool: "write_file", args }] },
        { finalAnswer: "done", stopReason: "completed" },
      ]);
      const paused = await runGraph(db, "grant-1", loopManifest("grant-1", true), { ...common, provider: firstProvider });
      expect(paused.status).toBe("paused");
      const granted = await resumeGraph(db, "grant-1", { ...common, provider: firstProvider, humanApprovalId: "a1", grantScope: "run" });
      expect(granted.status).toBe("paused");
      const done1 = await resumeGraph(db, "grant-1", { ...common, provider: firstProvider, humanApprovalId: "a2" });
      expect(done1.status).toBe("succeeded");
      expect(readFileSync(join(ext, "a.txt"), "utf8")).toBe("a");
      expect(readRun(db, "grant-1").filter((e) => e.kind === "grant.recorded")).toHaveLength(0);
      const secondProvider = scripted([
        { proposals: [{ tool: "write_file", args }] },
        { finalAnswer: "done", stopReason: "completed" },
      ]);
      const second = await runGraph(db, "grant-2", loopManifest("grant-2", true), {
        ...common,
        provider: secondProvider,
        handover: { fromRunId: "grant-1" },
      });
      expect(second.status).toBe("paused");
      expect(second.pauseReason).toBe("awaiting-ask");
      expect(readRun(db, "grant-2").filter((e) => e.kind === "grant.recorded")).toHaveLength(0);
      const approved = readRun(db, "grant-2")
        .filter((e) => e.kind === "tool.approved")
        .map((e) => JSON.parse(e.payload) as Record<string, unknown>);
      expect(approved.every((a) => !("grantEventId" in a))).toBe(true);
      expect(verifyProjections(db, "grant-2").ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test("7. toolsets carry: turn 2 starts with the swapped toolset and the same prefixRef", async () => {
    const { root, stateDir } = scratch("lma-m33a-ts-");
    const db = openLog(":memory:");
    const profile = { ...OPENCODE_GO, passBack: "none" as const };
    const registry = createRegistry([requestToolsetTool, askUserTool]);
    const manifest = (): GraphManifestSpec => ({
      id: "toolset-loop",
      version: "1.0.0",
      tier: "direct",
      planEnvelope: { allowedTools: ["request_toolset", "ask_user"], maxEffectClass: "self_config", allowOutsideRoot: false },
      entryNodeId: "loop-1",
      nodes: [
        { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "loop-1", to: "stop-1" }],
    });
    try {
      const firstProvider = scripted([
        { proposals: [{ tool: "request_toolset", args: { name: "web-test", reason: "need a browser" } }] },
        { proposals: [{ tool: "ask_user", args: { question: "go?" } }] },
        { finalAnswer: "done", stopReason: "completed" },
      ]);
      const baseOpts = { mode: "build" as const, projectRoot: root, stateDir, provider: firstProvider, profile, registry, approvePlan: true };
      const first = await runGraph(db, "ts-1", manifest(), baseOpts);
      expect(first.status).toBe("paused");
      const approved = await resumeGraph(db, "ts-1", { ...baseOpts, humanApprovalId: "h1" });
      expect(approved.status).toBe("paused");
      const final = await resumeGraph(db, "ts-1", { ...baseOpts, answer: "yes" });
      expect(final.status).toBe("succeeded");
      expect(readRun(db, "ts-1").filter((e) => e.kind === "toolset.swapped")).toHaveLength(1);
      const secondProvider = scripted([{ finalAnswer: "done", stopReason: "completed" }]);
      const second = await runGraph(db, "ts-2", manifest(), {
        ...baseOpts,
        provider: secondProvider,
        handover: { fromRunId: "ts-1" },
      });
      expect(second.status).toBe("succeeded");
      expect(handoverPayload(db, "ts-2").activeToolsets).toEqual(["web-test"]);
      const refs1 = prefixRefs(db, "ts-1");
      const refs2 = prefixRefs(db, "ts-2");
      expect(refs1.length).toBeGreaterThan(0);
      expect(refs2.length).toBeGreaterThan(0);
      expect(refs2[0]).toBe(refs1.at(-1)!);
      expect(verifyProjections(db, "ts-2").ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test("9. old logs: a pre-M0 fixture migrates, verifies, and replays unchanged", () => {
    const fx = join(import.meta.dir, "fixtures", "pre-m0", "paused-at-approval");
    const copy = mkdtempSync(join(tmpdir(), "lma-m33a-fx-"));
    dirs.push(copy);
    cpSync(fx, join(copy, "fx"), { recursive: true });
    const meta = JSON.parse(readFileSync(join(fx, "meta.json"), "utf8")) as { runId: string };
    const db = openLog(join(copy, "fx", "runs.db"));
    try {
      const events = readRun(db, meta.runId);
      expect(events.length).toBeGreaterThan(0);
      expect(verifyProjections(db, meta.runId).ok).toBe(true);
      const replay = replayRun(db, meta.runId);
      expect(replay.eventCount).toBe(events.length);
      expect(replay.timeline.map((t) => [t.kind, t.actor])).toEqual(events.map((e) => [e.kind, e.actor]));
    } finally {
      db.close();
    }
  });
});
