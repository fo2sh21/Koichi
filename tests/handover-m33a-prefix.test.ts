import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GovernorSettings } from "../src/context/governor.ts";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import type { CompiledRequest } from "../src/providers/types.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { readFileTool } from "../src/tools/read_file.ts";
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

function reasonManifest(id: string, tools: string[], effect: "file_write" | "read", verifyPath?: string): GraphManifestSpec {
  const verify =
    verifyPath === undefined
      ? []
      : [{ id: "v-1", kind: "verify", verifier: { verifierKind: "file_hash", path: verifyPath } } as const];
  return {
    id,
    version: "1.0.0",
    tier: "plan",
    entryNodeId: "r-1",
    planEnvelope: { allowedTools: tools, maxEffectClass: effect, allowOutsideRoot: false },
    nodes: [
      { id: "r-1", kind: "reason", declaredEffectClass: effect },
      ...verify,
      { id: "s-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges:
      verifyPath === undefined
        ? [{ from: "r-1", to: "s-1" }]
        : [
            { from: "r-1", to: "v-1" },
            { from: "v-1", to: "s-1", when: "pass" as const },
          ],
  };
}

const rwRegistry = createRegistry([readFileTool, writeFileTool]);
const prefixRefs = (db: ReturnType<typeof openLog>, runId: string): string[] =>
  readRun(db, runId)
    .filter((e) => e.kind === "model.request")
    .map((e) => (JSON.parse(e.payload) as { prefixRef: string }).prefixRef);
const deniedReasons = (db: ReturnType<typeof openLog>, runId: string): string[] =>
  readRun(db, runId)
    .filter((e) => e.kind === "tool.denied")
    .map((e) => (JSON.parse(e.payload) as { reason: string }).reason);
function handoverPayload(db: ReturnType<typeof openLog>, runId: string): Record<string, unknown> {
  const ev = readRun(db, runId).find((e) => e.kind === "session.handover");
  expect(ev).toBeDefined();
  return JSON.parse(ev!.payload) as Record<string, unknown>;
}
function messagesOf(provider: { requests: CompiledRequest[] }, turn: number): unknown[] {
  return (provider.requests[turn]!.body as { messages: unknown[] }).messages;
}

describe("handover follow-ups: prefix and read set", () => {
  test("1. cached prefix: turn 2 starts with exactly turn 1's messages plus the tool call and result", async () => {
    const { root, stateDir } = scratch("lma-m33a-cache-");
    const db = openLog(":memory:");
    try {
      const firstProvider = scripted([
        { proposals: [{ tool: "write_file", args: { path: "note.txt", content: "v1" } }] },
      ]);
      const first = await runGraph(db, "cache-1", reasonManifest("cache-1", ["write_file"], "file_write", "note.txt"), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: firstProvider,
        approvalsAllow: ["write_file"],
      });
      expect(first.status).toBe("succeeded");
      const secondProvider = scripted([{ finalAnswer: "second done", stopReason: "completed" }]);
      const second = await runGraph(db, "cache-2", reasonManifest("cache-2", ["write_file"], "file_write"), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: secondProvider,
        approvalsAllow: ["write_file"],
        handover: { fromRunId: "cache-1" },
      });
      expect(second.status).toBe("succeeded");
      const refs1 = prefixRefs(db, "cache-1");
      const refs2 = prefixRefs(db, "cache-2");
      expect(refs1.length).toBeGreaterThan(0);
      expect(refs2.length).toBeGreaterThan(0);
      expect(refs2[0]).toBe(refs1.at(-1)!);
      const m1 = messagesOf(firstProvider, firstProvider.requests.length - 1) as { role: string }[];
      const m2 = messagesOf(secondProvider, 0) as {
        role: string;
        content?: unknown;
        tool_calls?: { id: string; function: { name: string } }[];
        tool_call_id?: string;
      }[];
      expect(m2.slice(0, m1.length)).toEqual(m1);
      expect(m2.length).toBe(m1.length + 2);
      expect(m2.filter((m) => m.role === "user")).toHaveLength(1);
      const call = m2[m1.length]!;
      expect(call.role).toBe("assistant");
      expect(call.tool_calls).toHaveLength(1);
      expect(call.tool_calls![0]!.function.name).toBe("write_file");
      const result = m2[m1.length + 1]!;
      expect(result.role).toBe("tool");
      expect(result.tool_call_id).toBe(call.tool_calls![0]!.id);
      const s2 = JSON.stringify(m2);
      const callId = call.tool_calls![0]!.id;
      expect(s2.indexOf("Task: cache-1")).toBeLessThan(s2.indexOf('"tool_calls"'));
      expect(s2.indexOf('"tool_calls"')).toBeLessThan(s2.lastIndexOf(callId));
      expect(verifyProjections(db, "cache-2").ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test("2. stale between turns: a file read in turn 1 and changed on disk is refused in turn 2", async () => {
    const { root, stateDir } = scratch("lma-m33a-stale-");
    writeFileSync(join(root, "a.txt"), "alpha");
    const db = openLog(":memory:");
    const opts = { mode: "build" as const, projectRoot: root, stateDir, registry: rwRegistry };
    try {
      const first = await runGraph(db, "stale-1", loopManifest("stale-1"), {
        ...opts,
        provider: scripted([
          { proposals: [{ tool: "read_file", args: { path: "a.txt" } }] },
          { finalAnswer: "ready", stopReason: "completed" },
        ]),
      });
      expect(first.status).toBe("succeeded");
      writeFileSync(join(root, "a.txt"), "external");
      const second = await runGraph(db, "stale-2", loopManifest("stale-2"), {
        ...opts,
        provider: scripted([
          { proposals: [{ tool: "write_file", args: { path: "a.txt", content: "t2" } }] },
          { finalAnswer: "ok", stopReason: "completed" },
        ]),
        handover: { fromRunId: "stale-1" },
      });
      expect(second.status).toBe("succeeded");
      expect(deniedReasons(db, "stale-2")).toEqual(["a.txt changed since it was read; read it again"]);
      expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("external");
      expect(verifyProjections(db, "stale-2").ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test("3. read set chains over three turns: turn 1 read allows a turn 3 write", async () => {
    const { root, stateDir } = scratch("lma-m33a-chain-");
    writeFileSync(join(root, "a.txt"), "alpha");
    const db = openLog(":memory:");
    const opts = { mode: "build" as const, projectRoot: root, stateDir, registry: rwRegistry };
    try {
      const first = await runGraph(db, "chain-1", loopManifest("chain-1"), {
        ...opts,
        provider: scripted([
          { proposals: [{ tool: "read_file", args: { path: "a.txt" } }] },
          { finalAnswer: "ready", stopReason: "completed" },
        ]),
      });
      expect(first.status).toBe("succeeded");
      const midProvider = scripted([
        { proposals: [{ tool: "write_file", args: { path: "c.txt", content: "new" } }] },
        { finalAnswer: "mid", stopReason: "completed" },
      ]);
      const midOpts = { ...opts, provider: midProvider };
      const second = await runGraph(db, "chain-2", loopManifest("chain-2"), { ...midOpts, handover: { fromRunId: "chain-1" } });
      expect(second.status).toBe("paused");
      const confirmed = await resumeGraph(db, "chain-2", { ...midOpts, humanApprovalId: "h-chain-2" });
      expect(confirmed.status).toBe("succeeded");
      const chained = handoverPayload(db, "chain-2").readSet as Record<string, string>;
      expect(Object.keys(chained).some((k) => k.endsWith("a.txt"))).toBe(true);
      const thirdProvider = scripted([
        { proposals: [{ tool: "write_file", args: { path: "a.txt", content: "v3" } }] },
        { finalAnswer: "third", stopReason: "completed" },
      ]);
      const thirdOpts = { ...opts, provider: thirdProvider };
      const third = await runGraph(db, "chain-3", loopManifest("chain-3"), { ...thirdOpts, handover: { fromRunId: "chain-2" } });
      expect(third.status).toBe("paused");
      expect(deniedReasons(db, "chain-3")).toEqual([]);
      const done = await resumeGraph(db, "chain-3", { ...thirdOpts, humanApprovalId: "h-chain-3" });
      expect(done.status).toBe("succeeded");
      expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("v3");
      expect(verifyProjections(db, "chain-3").ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test("4. read set survives compaction: pre-compaction read stays writable, disk change still refused", async () => {
    const { root, stateDir } = scratch("lma-m33a-gov-");
    writeFileSync(join(root, "probe-target.txt"), "target-v1");
    writeFileSync(join(root, "probe-stale.txt"), "stale-v1");
    for (let i = 0; i < 40; i++) writeFileSync(join(root, `big${i}.txt`), `${i}`.padEnd(1500, "x"));
    const db = openLog(":memory:");
    const profile = { ...OPENCODE_GO, passBack: "none" as const, governor: { effectiveWindow: 20000 } as GovernorSettings };
    const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\n${s} notes`).join("\n");
    const RUN = "gov-1";
    const files = ["probe-target.txt", "probe-stale.txt", ...Array.from({ length: 40 }, (_, i) => `big${i}.txt`)];
    let next = 0;
    const reader = scripted((_turn, req) => {
      const last = (req.body.messages as { content?: unknown }[]).at(-1);
      if (String(last?.content ?? "").includes("Stop working on the task")) return { finalAnswer: SUMMARY, stopReason: "completed" };
      if (readRun(db, RUN).some((e) => e.kind === "governor.compacted")) return { finalAnswer: "done reading", stopReason: "completed" };
      return { proposals: [{ tool: "read_file", args: { path: files[Math.min(next++, files.length - 1)] } }] };
    });
    try {
      const first = await runGraph(
        db,
        RUN,
        {
          id: "gov-1",
          version: "1.0.0",
          tier: "direct",
          entryNodeId: "loop-1",
          nodes: [
            { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 40, terminationCondition: { op: "eq", path: "done", value: true } },
            { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
          ],
          edges: [{ from: "loop-1", to: "stop-1" }],
        },
        { mode: "build", projectRoot: root, stateDir, provider: reader, profile },
      );
      expect(first.status).toBe("succeeded");
      expect(readRun(db, RUN).filter((e) => e.kind === "governor.compacted").length).toBeGreaterThan(0);
      writeFileSync(join(root, "probe-stale.txt"), "changed-on-disk");
      const writer = scripted([
        {
          proposals: [
            { tool: "write_file", args: { path: "probe-target.txt", content: "target-v2" } },
            { tool: "write_file", args: { path: "probe-stale.txt", content: "hacked" } },
          ],
        },
        { finalAnswer: "ok", stopReason: "completed" },
      ]);
      const writerOpts = { mode: "build" as const, projectRoot: root, stateDir, provider: writer, registry: rwRegistry };
      const second = await runGraph(db, "gov-2", loopManifest("gov-2"), { ...writerOpts, handover: { fromRunId: RUN } });
      expect(second.status).toBe("paused");
      const done = await resumeGraph(db, "gov-2", { ...writerOpts, humanApprovalId: "h-gov-2" });
      expect(done.status).toBe("succeeded");
      expect(readFileSync(join(root, "probe-target.txt"), "utf8")).toBe("target-v2");
      expect(deniedReasons(db, "gov-2")).toEqual(["probe-stale.txt changed since it was read; read it again"]);
      expect(readFileSync(join(root, "probe-stale.txt"), "utf8")).toBe("changed-on-disk");
      expect(verifyProjections(db, "gov-2").ok).toBe(true);
    } finally {
      db.close();
    }
  });
});
