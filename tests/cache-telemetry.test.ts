import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { runCompaction } from "../src/graph/engine/compact-run.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { createAnthropicProvider } from "../src/providers/anthropic.ts";
import { createFallbackProvider } from "../src/providers/fallback.ts";
import { createOpenAICompatProvider } from "../src/providers/openai-compat.ts";
import { ANTHROPIC, DEEPSEEK, localProfile, type DialectProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { auditRun } from "../src/runtime/cli.ts";

const FAKE_KEY = ["test", "cred", "01"].join("-");
const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = mkdtempSync(join(tmpdir(), `lma-cache-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "alpha");
  return { db: openLog(":memory:"), root, stateDir };
}

const directGraph: GraphManifestSpec = {
  id: "cache-direct",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 5, prompt: "hi", terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

const jsonRes = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

const modelResponses = (db: ReturnType<typeof openLog>, runId: string) =>
  readRun(db, runId)
    .filter((e) => e.kind === "model.response")
    .map((e) => ({ seq: e.seq, payload: JSON.parse(e.payload) as Record<string, unknown> }));

describe("L1 cache-hit telemetry in model.response", () => {
  test("DeepSeek-style profile (cachedInsideInput: true) logs inputTokens as promptTokens", async () => {
    const { db, root, stateDir } = setup("deepseek");
    const provider = createOpenAICompatProvider(DEEPSEEK, {
      apiKey: FAKE_KEY,
      fetchImpl: (async () =>
        jsonRes({
          choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1000, completion_tokens: 20, prompt_cache_hit_tokens: 400 },
        })) as unknown as typeof fetch,
      random: () => 0.5,
      nowMs: () => 0,
      sleep: async () => {},
    });
    const out = await runGraph(db, "r-ds", directGraph, { mode: "build", projectRoot: root, stateDir, provider, profile: DEEPSEEK });
    expect(out.status).toBe("succeeded");
    const [resp] = modelResponses(db, "r-ds");
    expect(resp!.payload.promptTokens).toBe(1000);
    expect(resp!.payload.usage).toEqual({ inputTokens: 1000, outputTokens: 20, cacheReadTokens: 400 });
    db.close();
  });

  test("profile with cachedInsideInput unset adds cacheReadTokens to inputTokens", async () => {
    const { db, root, stateDir } = setup("unset");
    const profile: DialectProfile = localProfile("http://127.0.0.1:9/v1");
    const provider = createOpenAICompatProvider(profile, {
      fetchImpl: (async () =>
        jsonRes({
          choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 600, completion_tokens: 15, prompt_tokens_details: { cached_tokens: 400 } },
        })) as unknown as typeof fetch,
      random: () => 0.5,
      nowMs: () => 0,
      sleep: async () => {},
    });
    const out = await runGraph(db, "r-unset", directGraph, { mode: "build", projectRoot: root, stateDir, provider, profile });
    expect(out.status).toBe("succeeded");
    const [resp] = modelResponses(db, "r-unset");
    expect(resp!.payload.promptTokens).toBe(1000);
    expect(resp!.payload.usage).toEqual({ inputTokens: 600, outputTokens: 15, cacheReadTokens: 400 });
    db.close();
  });

  test("Anthropic usage (cache read and creation) logs promptTokens equal to summed inputTokens", async () => {
    const { db, root, stateDir } = setup("anth");
    const provider = createAnthropicProvider(ANTHROPIC, {
      apiKey: FAKE_KEY,
      fetchImpl: (async () =>
        jsonRes({
          id: "msg_1",
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "done" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 12, cache_creation_input_tokens: 300, cache_read_input_tokens: 4000, output_tokens: 20 },
        })) as unknown as typeof fetch,
      random: () => 0.5,
      nowMs: () => 0,
      sleep: async () => {},
    });
    const out = await runGraph(db, "r-anth", directGraph, { mode: "build", projectRoot: root, stateDir, provider, profile: ANTHROPIC });
    expect(out.status).toBe("succeeded");
    const [resp] = modelResponses(db, "r-anth");
    expect(resp!.payload.promptTokens).toBe(4312);
    expect(resp!.payload.usage).toEqual({ inputTokens: 4312, outputTokens: 20, cacheReadTokens: 4000, cacheWriteTokens: 300 });
    db.close();
  });

  test("no cache field omits promptTokens, and fallback hop omits promptTokens", async () => {
    const { db, root, stateDir } = setup("omit");
    const noCache = createOpenAICompatProvider(DEEPSEEK, {
      apiKey: FAKE_KEY,
      fetchImpl: (async () =>
        jsonRes({
          choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 500, completion_tokens: 10 },
        })) as unknown as typeof fetch,
      random: () => 0.5,
      nowMs: () => 0,
      sleep: async () => {},
    });
    await runGraph(db, "r-nocache", directGraph, { mode: "build", projectRoot: root, stateDir, provider: noCache, profile: DEEPSEEK });
    const [noCacheResp] = modelResponses(db, "r-nocache");
    expect("promptTokens" in noCacheResp!.payload).toBe(false);

    const primary = createOpenAICompatProvider(DEEPSEEK, {
      apiKey: FAKE_KEY,
      maxTransportRetries: 0,
      fetchImpl: (async () => jsonRes({ error: "unavailable" }, 503)) as unknown as typeof fetch,
      random: () => 0.5,
      nowMs: () => 0,
      sleep: async () => {},
    });
    const backup = createOpenAICompatProvider(localProfile("http://127.0.0.1:9/v1", { id: "backup", passBack: "required" }), {
      fetchImpl: (async () =>
        jsonRes({
          choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 800, completion_tokens: 10, prompt_cache_hit_tokens: 200 },
        })) as unknown as typeof fetch,
      random: () => 0.5,
      nowMs: () => 0,
      sleep: async () => {},
    });
    const fb = createFallbackProvider([{ provider: primary }, { provider: backup }]);
    const out = await runGraph(db, "r-fb", directGraph, { mode: "build", projectRoot: root, stateDir, provider: fb, profile: DEEPSEEK });
    expect(out.status).toBe("succeeded");
    expect(readRun(db, "r-fb").some((e) => e.kind === "provider.fallback")).toBe(true);
    const [fbResp] = modelResponses(db, "r-fb");
    expect("promptTokens" in fbResp!.payload).toBe(false);
    expect(fbResp!.payload.usage).toEqual({ inputTokens: 800, outputTokens: 10, cacheReadTokens: 200 });
    db.close();
  });

  test("summary calls via compact-run log promptTokens on model.response and appear with purpose in audit", async () => {
    const { db, root, stateDir } = setup("summary");
    const big = "x".repeat(4_000);
    const summaryText = SUMMARY_SECTIONS.map((s) => `## ${s}\nnotes`).join("\n");
    const provider = createStubProvider(
      [stubTurn({ text: summaryText, usage: { inputTokens: 800, outputTokens: 40, cacheReadTokens: 600 } })],
      { passBack: "omit-as-run" },
    );
    const desugared = desugarManifest(directGraph, { registry: defaultRegistry(), projectRoot: root });
    startRun(db, "r-sum");
    const rc = new RunContext(
      db,
      desugared,
      {
        v: 2,
        runId: "r-sum",
        manifest: directGraph,
        registrySnapshot: desugared.registrySnapshot,
        planEnvelope: desugared.planEnvelope,
        cursor: {
          currentNodeId: "loop-1",
          frames: [],
          stateEntries: [],
          observations: [],
          trackedPaths: [],
          consecutiveFailures: 0,
          callHistory: [],
          repairCounts: [],
          pendingProposal: null,
        },
      },
      { mode: "build", projectRoot: root, stateDir, provider, profile: DEEPSEEK },
      {},
      new Set(),
      0,
    );
    appendTranscript(db, "r-sum", [
      { source: "user", item: { kind: "user_text", text: "go" } },
      { source: "model", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id: "c1", idGenerated: false, name: "read_file", args: { path: "a.txt" } }] } },
      { source: "tool", item: { kind: "tool_result", toolCallId: "c1", ok: true, content: big } },
    ]);
    const res = await runCompaction(rc, provider, "loop-1", 2, { reminderTokens: 500 }, AbortSignal.timeout(5000));
    expect(res.ok).toBe(true);
    const [resp] = modelResponses(db, "r-sum");
    expect(resp!.payload.purpose).toBe("summary");
    expect(resp!.payload.promptTokens).toBe(800);
    const audit = auditRun(db, "r-sum", stateDir, defaultRegistry());
    expect(audit.cache).toEqual({
      turns: 1,
      promptTokens: 800,
      cacheReadTokens: 600,
      hitRatio: 0.75,
      perTurn: [{ seq: resp!.seq, promptTokens: 800, cacheReadTokens: 600, hitRatio: 0.75, purpose: "summary" }],
    });
    db.close();
  });
});

describe("L1 auditRun cache report", () => {
  test("computes exact per-turn and total ratios across three turns, and turns: 0 / hitRatio: null without cache fields", async () => {
    const { db, root, stateDir } = setup("audit-3");
    const provider = createStubProvider([
      stubTurn({ calls: [{ name: "read_file", args: { path: "a.txt" } }], usage: { inputTokens: 1000, outputTokens: 10, cacheReadTokens: 250 } }),
      stubTurn({ calls: [{ name: "read_file", args: { path: "a.txt" } }], usage: { inputTokens: 1500, outputTokens: 10, cacheReadTokens: 750 } }),
      stubTurn({ text: "done", usage: { inputTokens: 2500, outputTokens: 10, cacheReadTokens: 1500 } }),
    ]);
    const out = await runGraph(db, "r-3turns", directGraph, { mode: "build", projectRoot: root, stateDir, provider, profile: DEEPSEEK });
    expect(out.status).toBe("succeeded");
    const resps = modelResponses(db, "r-3turns");
    expect(resps.map((r) => r.payload.promptTokens)).toEqual([1000, 1500, 2500]);

    const audit = auditRun(db, "r-3turns", stateDir, defaultRegistry());
    expect(audit.ok).toBe(true);
    expect(audit.cache).toEqual({
      turns: 3,
      promptTokens: 5000,
      cacheReadTokens: 2500,
      hitRatio: 0.5,
      perTurn: [
        { seq: resps[0]!.seq, promptTokens: 1000, cacheReadTokens: 250, hitRatio: 0.25 },
        { seq: resps[1]!.seq, promptTokens: 1500, cacheReadTokens: 750, hitRatio: 0.5 },
        { seq: resps[2]!.seq, promptTokens: 2500, cacheReadTokens: 1500, hitRatio: 0.6 },
      ],
    });

    const plainProv = createStubProvider([stubTurn({ text: "ok", usage: { inputTokens: 100, outputTokens: 5 } })]);
    const plainOut = await runGraph(db, "r-plain", directGraph, { mode: "build", projectRoot: root, stateDir, provider: plainProv });
    expect(plainOut.status).toBe("succeeded");
    expect(auditRun(db, "r-plain", stateDir, defaultRegistry()).cache).toEqual({
      turns: 0,
      promptTokens: 0,
      cacheReadTokens: 0,
      hitRatio: null,
      perTurn: [],
    });
    db.close();
  });

  test("handles zero totals without NaN and flags cacheReadTokens > promptTokens as a finding", async () => {
    const { db, root, stateDir } = setup("audit-edge");
    const prov = createStubProvider([
      stubTurn({ calls: [{ name: "read_file", args: { path: "a.txt" } }], usage: { inputTokens: 100, outputTokens: 5, cacheReadTokens: 150 } }),
      stubTurn({ text: "ok", usage: { inputTokens: 0, outputTokens: 5, cacheReadTokens: 20 } }),
    ]);
    await runGraph(db, "r-edge", directGraph, { mode: "build", projectRoot: root, stateDir, provider: prov, profile: DEEPSEEK });
    const resps = modelResponses(db, "r-edge");
    const audit = auditRun(db, "r-edge", stateDir, defaultRegistry());
    expect(audit.findings).toContain(`model.response at seq=${resps[0]!.seq} has cacheReadTokens (150) > promptTokens (100)`);
    expect(audit.findings).toContain(`model.response at seq=${resps[1]!.seq} has cacheReadTokens (20) > promptTokens (0)`);
    expect(audit.cache.turns).toBe(2);
    expect(audit.cache.perTurn[1]!.hitRatio).toBe(0);

    await runGraph(db, "r-zero", directGraph, {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider: createStubProvider([stubTurn({ text: "ok", usage: { inputTokens: 0, outputTokens: 1, cacheReadTokens: 0 } })]),
      profile: DEEPSEEK,
    });
    expect(auditRun(db, "r-zero", stateDir, defaultRegistry()).cache.hitRatio).toBeNull();
    db.close();
  });
});
