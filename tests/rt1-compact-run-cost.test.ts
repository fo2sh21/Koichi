import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { budgetStatus, openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createFallbackProvider } from "../src/providers/fallback.ts";
import { createOpenAICompatProvider } from "../src/providers/openai-compat.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = mkdtempSync(join(tmpdir(), `rt1-compact-cost-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "big.txt"), "x".repeat(4000));
  return { db: openLog(":memory:"), opts: { mode: "build" as const, projectRoot: root, stateDir } };
}

const VALID_SUMMARY = [
  "## Goal",
  "g",
  "## Done",
  "d",
  "## Decisions",
  "dec",
  "## Files touched",
  "none",
  "## Failed attempts",
  "none",
  "## Open problems",
  "none",
  "## Next",
  "finish",
].join("\n");

const loopManifest: GraphManifestSpec = {
  id: "compact-cost-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    {
      id: "loop-1",
      kind: "loop",
      declaredEffectClass: "read",
      maxIterations: 10,
      terminationCondition: { op: "eq", path: "done", value: true },
    },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

describe("rt1: compact-run summary cost and fallback/degraded logging", () => {
  test("summary turn cost from usage.priceUsd (and Go list_cost with cost:0) is counted in budgetStatus", async () => {
    const { db, opts } = setup("go-list-cost");
    let call = 0;
    const goProvider = createOpenAICompatProvider(OPENCODE_GO, {
      apiKey: ["test", "key"].join("-"),
      fetchImpl: (async () => {
        call++;
        if (call === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: "",
                    reasoning_content: "read big.txt",
                    tool_calls: [{ id: "c1", function: { name: "read_file", arguments: '{"path":"big.txt"}' } }],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: {
                prompt_tokens: 1000,
                completion_tokens: 20,
                cost: 0,
                opencode: { list_cost: 0.1, billing_source: "go" },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (call === 2) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: "",
                    reasoning_content: "check time",
                    tool_calls: [{ id: "c2", function: { name: "current_time", arguments: "{}" } }],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: {
                prompt_tokens: 9000,
                completion_tokens: 20,
                cost: 0,
                opencode: { list_cost: 0.15, billing_source: "go" },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (call === 3) {
          return new Response(
            JSON.stringify({
              choices: [{ message: { role: "assistant", content: VALID_SUMMARY }, finish_reason: "stop" }],
              usage: {
                prompt_tokens: 5000,
                completion_tokens: 100,
                cost: 0,
                opencode: { list_cost: 0.25, billing_source: "go" },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
            usage: {
              prompt_tokens: 500,
              completion_tokens: 10,
              cost: 0,
              opencode: { list_cost: 0.05, billing_source: "go" },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
      random: () => 0.5,
      nowMs: () => 0,
      sleep: async () => {},
    });

    const profile = {
      ...OPENCODE_GO,
      streaming: false,
      instructionFiles: "off" as const,
      governor: { effectiveWindow: 10_000, level2Fraction: 0.45, level3Fraction: 0.85 },
    };

    const out = await runGraph(db, "go-compact-cost", loopManifest, {
      ...opts,
      provider: goProvider,
      profile,
    });
    expect(out.status).toBe("succeeded");

    const summaryEv = readRun(db, "go-compact-cost").find(
      (e) => e.kind === "model.response" && JSON.parse(e.payload).purpose === "summary",
    )!;
    expect(summaryEv).toBeDefined();
    expect(summaryEv.cost_usd).toBeCloseTo(0.25, 12);
    expect(budgetStatus(db, "go-compact-cost").costUsed).toBeCloseTo(0.1 + 0.15 + 0.25 + 0.05, 12);
    db.close();
  });

  test("summary turn logs provider.fallback and provider.degraded events", async () => {
    const { db, opts } = setup("fb");
    const primary = createStubProvider(
      [
        stubTurn({
          calls: [{ id: "c1", name: "read_file", args: { path: "big.txt" } }],
          usage: { inputTokens: 1000, outputTokens: 10, priceUsd: 0.01 },
        }),
        stubTurn({
          calls: [{ id: "c2", name: "current_time", args: {} }],
          usage: { inputTokens: 9000, outputTokens: 10, priceUsd: 0.01 },
        }),
        [{ type: "degraded", cause: "stream_options" }, { type: "error", kind: "server", status: 503, message: "down", fallbackEligible: true, attempts: 1 }],
        stubTurn({ text: "done", usage: { inputTokens: 100, outputTokens: 5, priceUsd: 0.01 } }),
      ],
      { passBack: "none" },
    );
    const backup = {
      ...createStubProvider([stubTurn({ text: VALID_SUMMARY, usage: { inputTokens: 500, outputTokens: 50, priceUsd: 0.02 } })], { passBack: "none" }),
      id: "backup",
    };
    const provider = createFallbackProvider([{ provider: primary }, { provider: backup }]);
    const profile = {
      ...OPENCODE_GO,
      passBack: "none" as const,
      instructionFiles: "off" as const,
      governor: { effectiveWindow: 10_000, level2Fraction: 0.45, level3Fraction: 0.85 },
    };

    const out = await runGraph(db, "compact-fb", loopManifest, { ...opts, provider, profile });
    expect(out.status).toBe("succeeded");

    const events = readRun(db, "compact-fb");
    const summaryEv = events.find((e) => e.kind === "model.response" && JSON.parse(e.payload).purpose === "summary");
    expect(summaryEv).toBeDefined();
    expect(events.some((e) => e.kind === "provider.fallback")).toBe(true);
    expect(events.some((e) => e.kind === "provider.degraded")).toBe(true);
    db.close();
  });
});
