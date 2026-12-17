import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { canonicalJson } from "../src/core/jcs.ts";
import { rebuildRunProjections, verifyProjections } from "../src/core/projections.ts";
import { liveRows } from "../src/context/mask.ts";
import { SUMMARY_MAX_CHARS, SUMMARY_SECTIONS, summaryItemText } from "../src/context/summary.ts";
import { compile } from "../src/context/compiler.ts";
import { pinnedPrefix } from "../src/graph/engine/provider-turn.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { PersistedGraphState } from "../src/graph/engine/types.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import type { HostVerifierFn } from "../src/graph/verifier.ts";
import { OPENCODE_GO, type DialectProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn, type StubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-sum-ver-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  for (let i = 0; i < 40; i++) writeFileSync(join(root, `big${i}.txt`), `${i}`.padEnd(1_500, "x"));
  return { root, stateDir };
}

const profile = (effectiveWindow = 20_000): DialectProfile => ({ ...OPENCODE_GO, passBack: "none", governor: { effectiveWindow } });
const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\n${s} notes`).join("\n");
type Msg = { role: string; content?: unknown; tool_calls?: unknown[] };
const msgs = (r: CompiledRequest) => r.body.messages as Msg[];
const isSummaryRequest = (r: CompiledRequest) => String(msgs(r).at(-1)?.content ?? "").includes("Stop working on the task");
const read = (turn: number): StubTurn => stubTurn({ text: "reading", calls: [{ name: "read_file", args: { path: `big${turn}.txt` } }] });
const summaryItems = (db: ReturnType<typeof openLog>, runId: string) =>
  liveRows(db, runId)
    .map((r) => r.item)
    .filter((i): i is { kind: "summary"; text: string } => i.kind === "summary");

function verifyThenLoopManifest(id: string): GraphManifestSpec {
  return {
    id,
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "ver-1",
    nodes: [
      { id: "ver-1", kind: "verify", verifier: { verifierKind: "host_hook", hookName: "check", targetNodeId: "t1" } },
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 40, terminationCondition: { op: "eq", path: "done1", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [
      { from: "ver-1", to: "loop-1", when: "fail" },
      { from: "ver-1", to: "stop-1", when: "pass" },
      { from: "loop-1", to: "stop-1" },
    ],
  };
}

describe("live compaction summary unresolved verifier errors", () => {
  test("appends ## Unresolved verifier errors section at the end when a verifier has failed, without counting against summary validation", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const maxBody = SUMMARY_SECTIONS.map((s, idx) => (idx === 0 ? `## ${s}\n${"a".repeat(SUMMARY_MAX_CHARS - 200)}` : `## ${s}\nok`)).join("\n");
    expect(maxBody.length).toBeLessThanOrEqual(SUMMARY_MAX_CHARS);
    expect(maxBody.length + 100).toBeGreaterThan(SUMMARY_MAX_CHARS);

    const manifest = verifyThenLoopManifest("ver-fail-compact");

    const verifierHooks = new Map<string, HostVerifierFn>([
      ["check", async () => ({ passed: false, detail: "check failed: missing export foo" })],
    ]);

    let summarized = false;
    const provider = createStubProvider((req, turn) => {
      if (isSummaryRequest(req)) {
        summarized = true;
        expect(String(msgs(req).at(-1)?.content ?? "")).not.toContain("Unresolved verifier errors");
        return stubTurn({ text: maxBody });
      }
      return summarized ? stubTurn({ text: "done" }) : read(turn);
    });

    const out = await runGraph(db, "sum-ver-1", manifest, { mode: "build", projectRoot: root, stateDir, provider, profile: profile(), verifierHooks });
    expect(out.status).toBe("succeeded");

    const summaries = summaryItems(db, "sum-ver-1");
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.text.endsWith("\n\n## Unresolved verifier errors\n- check failed: missing export foo")).toBe(true);
    expect(summaries[0]!.text.length).toBeGreaterThan(SUMMARY_MAX_CHARS);

    const si = provider.requests.findIndex(isSummaryRequest);
    const nextReq = provider.requests[si + 1]!;
    expect(String(msgs(nextReq)[2]!.content)).toBe(summaries[0]!.text);
    expect(verifyProjections(db, "sum-ver-1").ok).toBe(true);
    db.close();
  });

  test("clears resolved verifier errors on a later compaction and strips old section from previous summary", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const manifest: GraphManifestSpec = {
      id: "ver-pass-next-compact",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "ver-1",
      nodes: [
        { id: "ver-1", kind: "verify", verifier: { verifierKind: "host_hook", hookName: "check", targetNodeId: "t1" } },
        { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 25, terminationCondition: { op: "eq", path: "done1", value: true } },
        { id: "loop-2", kind: "loop", declaredEffectClass: "read", maxIterations: 25, terminationCondition: { op: "eq", path: "done2", value: true } },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "ver-1", to: "loop-1", when: "fail", isRepairEdge: true, maxRepairRounds: 2 },
        { from: "loop-1", to: "ver-1" },
        { from: "ver-1", to: "loop-2", when: "pass" },
        { from: "loop-2", to: "stop-1" },
      ],
    };

    let hookCalls = 0;
    const verifierHooks = new Map<string, HostVerifierFn>([
      [
        "check",
        async () => {
          hookCalls += 1;
          return hookCalls === 1 ? { passed: false, detail: "lint failed on a.ts" } : { passed: true };
        },
      ],
    ]);

    let summaryCount = 0;
    let fileIdx = 0;
    const provider = createStubProvider((req) => {
      if (isSummaryRequest(req)) {
        summaryCount += 1;
        if (summaryCount === 2) {
          const prompt = String(msgs(req).at(-1)?.content ?? "");
          expect(prompt).toContain("An earlier summary already covers the start of the run");
          expect(prompt).not.toContain("## Unresolved verifier errors");
          expect(prompt).not.toContain("lint failed on a.ts");
        }
        return stubTurn({ text: SUMMARY });
      }
      if (summaryCount === 0) return read(fileIdx++);
      if (summaryCount === 1 && hookCalls === 1) return stubTurn({ text: "fixed" });
      if (summaryCount === 1 && hookCalls >= 2) return read(fileIdx++);
      return stubTurn({ text: "all done" });
    });

    const out = await runGraph(db, "sum-ver-2", manifest, { mode: "build", projectRoot: root, stateDir, provider, profile: profile(), verifierHooks });
    expect(out.status).toBe("succeeded");
    expect(summaryCount).toBe(2);

    const summaries = summaryItems(db, "sum-ver-2");
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.text).not.toContain("## Unresolved verifier errors");
    expect(summaries[0]!.text).not.toContain("lint failed on a.ts");
    expect(summaries[0]!.text).toMatch(/\(This summary replaces events \d+–\d+ of the run log\.\)$/);
    expect(verifyProjections(db, "sum-ver-2").ok).toBe(true);
    db.close();
  });

  test("with errors on two targets and one passing, only the remaining target error stays", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const manifest: GraphManifestSpec = {
      id: "ver-two-targets",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "ver-a",
      nodes: [
        { id: "ver-a", kind: "verify", verifier: { verifierKind: "host_hook", hookName: "checkA", targetNodeId: "a" } },
        { id: "ver-b", kind: "verify", verifier: { verifierKind: "host_hook", hookName: "checkB", targetNodeId: "b" } },
        { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 25, terminationCondition: { op: "eq", path: "done1", value: true } },
        { id: "ver-a-fix", kind: "verify", verifier: { verifierKind: "host_hook", hookName: "passA", targetNodeId: "a" } },
        { id: "loop-2", kind: "loop", declaredEffectClass: "read", maxIterations: 25, terminationCondition: { op: "eq", path: "done2", value: true } },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "ver-a", to: "ver-b", when: "fail" },
        { from: "ver-b", to: "loop-1", when: "fail" },
        { from: "loop-1", to: "ver-a-fix" },
        { from: "ver-a-fix", to: "loop-2", when: "pass" },
        { from: "loop-2", to: "stop-1" },
      ],
    };

    const verifierHooks = new Map<string, HostVerifierFn>([
      ["checkA", async () => ({ passed: false, detail: "target a broken" })],
      ["checkB", async () => ({ passed: false, detail: "target b broken" })],
      ["passA", async () => ({ passed: true })],
    ]);

    let summaryCount = 0;
    let firstCompactionSummary = "";
    let inLoop2 = false;
    let fileIdx = 0;
    const provider = createStubProvider((req) => {
      if (isSummaryRequest(req)) {
        summaryCount += 1;
        if (summaryCount === 2) {
          const prompt = String(msgs(req).at(-1)?.content ?? "");
          expect(prompt).not.toContain("target a broken");
          expect(prompt).not.toContain("target b broken");
        }
        return stubTurn({ text: SUMMARY });
      }
      if (summaryCount === 0) return read(fileIdx++);
      if (summaryCount === 1 && !inLoop2) {
        firstCompactionSummary = String(msgs(req)[2]?.content ?? "");
        inLoop2 = true;
        return stubTurn({ text: "fixing a" });
      }
      if (summaryCount === 1) return read(fileIdx++);
      return stubTurn({ text: "finished" });
    });

    const out = await runGraph(db, "sum-ver-two", manifest, { mode: "build", projectRoot: root, stateDir, provider, profile: profile(), verifierHooks });
    expect(out.status).toBe("succeeded");
    expect(summaryCount).toBe(2);
    expect(firstCompactionSummary.endsWith("## Unresolved verifier errors\n- target a broken\n- target b broken")).toBe(true);

    const summaries = summaryItems(db, "sum-ver-two");
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.text.endsWith("\n\n## Unresolved verifier errors\n- target b broken")).toBe(true);
    expect(summaries[0]!.text).not.toContain("target a broken");
    db.close();
  });

  test("no verifier events leaves summary byte-identical to summaryItemText", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const manifest: GraphManifestSpec = {
      id: "no-verifiers",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "loop-1",
      nodes: [
        { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 40, terminationCondition: { op: "eq", path: "done", value: true } },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "loop-1", to: "stop-1" }],
    };

    let summarized = false;
    const provider = createStubProvider((req, turn) => {
      if (isSummaryRequest(req)) {
        summarized = true;
        return stubTurn({ text: SUMMARY });
      }
      return summarized ? stubTurn({ text: "done" }) : read(turn);
    });

    const out = await runGraph(db, "sum-ver-none", manifest, { mode: "build", projectRoot: root, stateDir, provider, profile: profile() });
    expect(out.status).toBe("succeeded");
    expect(readRun(db, "sum-ver-none").some((e) => e.kind.startsWith("verifier."))).toBe(false);

    const comp = readRun(db, "sum-ver-none")
      .filter((e) => e.kind === "transcript.rewrite")
      .map((e) => JSON.parse(e.payload) as { kind: string; reason: string })
      .find((p) => p.kind === "compaction")!;
    const m = comp.reason.match(/^summarized events (\d+)–(\d+)$/)!;
    const summaries = summaryItems(db, "sum-ver-none");
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.text).toBe(summaryItemText(SUMMARY, Number(m[1]), Number(m[2])));
    db.close();
  });

  test("a secret-looking reason is redacted in the stored summary", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const secret = ["sk", "ant", "secret1234567890"].join("-");
    const manifest = verifyThenLoopManifest("ver-secret");

    const verifierHooks = new Map<string, HostVerifierFn>([
      ["check", async () => ({ passed: false, detail: `auth check saw ${secret}` })],
    ]);

    let summarized = false;
    const provider = createStubProvider((req, turn) => {
      if (isSummaryRequest(req)) {
        summarized = true;
        return stubTurn({ text: SUMMARY });
      }
      return summarized ? stubTurn({ text: "done" }) : read(turn);
    });

    const out = await runGraph(db, "sum-ver-secret", manifest, { mode: "build", projectRoot: root, stateDir, provider, profile: profile(), verifierHooks });
    expect(out.status).toBe("succeeded");

    const summaries = summaryItems(db, "sum-ver-secret");
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.text).toContain("## Unresolved verifier errors");
    expect(summaries[0]!.text).toContain("[REDACTED:VALUE]");
    expect(summaries[0]!.text).not.toContain(secret);
    db.close();
  });

  test("replay and resume rebuild the same request after compaction", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const manifest = verifyThenLoopManifest("ver-replay-resume");

    const verifierHooks = new Map<string, HostVerifierFn>([
      ["check", async () => ({ passed: false, detail: "schema_check missing key: ok" })],
    ]);

    let summarized = false;
    const provider = createStubProvider((req, turn) => {
      if (isSummaryRequest(req)) {
        summarized = true;
        return stubTurn({ text: SUMMARY });
      }
      if (summarized) {
        return stubTurn({ text: "asking", calls: [{ name: "ask_user", args: { question: "Proceed?" } }] });
      }
      return read(turn);
    });

    const paused = await runGraph(db, "sum-ver-replay", manifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      profile: profile(),
      verifierHooks,
    });
    expect(paused.status).toBe("paused");
    expect(paused.pauseReason).toBe("awaiting-ask");

    const si = provider.requests.findIndex(isSummaryRequest);
    const postCompactReq = provider.requests[si + 1]!;
    expect(String(msgs(postCompactReq)[2]!.content)).toContain("## Unresolved verifier errors\n- schema_check missing key: ok");

    const beforeReplay = liveRows(db, "sum-ver-replay").map((r) => r.item);
    rebuildRunProjections(db, "sum-ver-replay");
    const afterReplay = liveRows(db, "sum-ver-replay").map((r) => r.item);
    expect(afterReplay).toEqual(beforeReplay);
    const desugared = desugarManifest(manifest, { registry: defaultRegistry(), projectRoot: root, verifierHooks });
    const persisted: PersistedGraphState = {
      runId: "sum-ver-replay",
      manifest,
      registrySnapshot: desugared.registrySnapshot,
      planEnvelope: desugared.planEnvelope,
      cursor: { currentNodeId: null, frames: [], stateEntries: [], observations: [], trackedPaths: [], consecutiveFailures: 0, callHistory: [], repairCounts: [], pendingProposal: null },
    };
    const rc = new RunContext(db, desugared, persisted, { mode: "build", projectRoot: root, stateDir, profile: profile(), verifierHooks }, {}, new Set(), Date.now());
    const replayedCompiled = compile(pinnedPrefix(rc).bytes, afterReplay, { passBack: provider.capabilities.passBack, profile: profile() });
    expect(canonicalJson(msgs(replayedCompiled)[2])).toBe(canonicalJson(msgs(postCompactReq)[2]));

    const resumedProvider = createStubProvider(() => stubTurn({ text: "done" }));
    const resumed = await resumeGraph(db, "sum-ver-replay", {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider: resumedProvider,
      profile: profile(),
      verifierHooks,
      answer: "yes",
    });
    expect(resumed.status).toBe("succeeded");
    const resumedReq = resumedProvider.requests[0]!;
    expect(canonicalJson(msgs(resumedReq).slice(0, 3))).toBe(canonicalJson(msgs(postCompactReq).slice(0, 3)));
    expect(verifyProjections(db, "sum-ver-replay").ok).toBe(true);
    db.close();
  });
});
