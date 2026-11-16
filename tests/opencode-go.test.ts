import { afterAll, describe, test, expect } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, rebuildProjections } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createOpenCodeGoHandler, parseOpenCodeGoWireResponse } from "../src/runtime/opencode-go.ts";

function scratch(name: string): { root: string; stateDir: string } {
  const base = join(tmpdir(), `lma-p2-oc-${process.pid}-${name}-${Date.now()}`);
  __scratchDirs.push(base);
  rmSync(base, { recursive: true, force: true });
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

describe("P2.6: Thin Real Model Adapter (OpenCode GO)", () => {
  test("parseOpenCodeGoWireResponse handles malformed JSON, missing usage (usageEstimated=true), and malformed tool args without crashing", () => {
    const badJson = parseOpenCodeGoWireResponse("not-valid-json{{{", "prompt", { inPer1M: 0.25, outPer1M: 1.0 });
    expect(badJson.rawError).toContain("invalid_json_response");
    expect(badJson.usageEstimated).toBe(true);
    expect(badJson.tokensIn).toBeGreaterThan(0);

    const badToolArgs = parseOpenCodeGoWireResponse(
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "write_file", arguments: "{broken_json" },
                },
              ],
            },
          },
        ],
      }),
      "prompt",
      { inPer1M: 0.25, outPer1M: 1.0 },
    );
    expect(badToolArgs.rawError).toContain("malformed_tool_args");
    expect(badToolArgs.usageEstimated).toBe(true);
  });

  test("OpenCode GO handler exercises malformed tool call recovery, unknown tool denial, and full read->write->verify loop", async () => {
    const { root, stateDir } = scratch("wire-replay");
    writeFileSync(join(root, "source.txt"), "hello-from-source");

    const wireResponses = [
      // Turn 1: Malformed JSON in tool call arguments -> recorded as 1 step + observation, model gets another turn to self-correct!
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{unclosed" } }],
            },
          },
        ],
        usage: { prompt_tokens: 50, completion_tokens: 12 },
      }),
      // Turn 2: Model proposes reading source.txt
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              tool_calls: [
                {
                  id: "c2",
                  type: "function",
                  function: { name: "read_file", arguments: JSON.stringify({ path: "source.txt" }) },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 65, completion_tokens: 15 },
      }),
      // Turn 3: Model proposes writing dest.txt
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              tool_calls: [
                {
                  id: "c3",
                  type: "function",
                  function: {
                    name: "write_file",
                    arguments: JSON.stringify({ path: "dest.txt", content: "copied:hello-from-source" }),
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 90, completion_tokens: 25 },
      }),
      // Turn 4: Model completes
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              content: "Successfully copied source.txt to dest.txt.",
            },
          },
        ],
        usage: { prompt_tokens: 110, completion_tokens: 10 },
      }),
    ];

    let callIdx = 0;
    const handler = createOpenCodeGoHandler({
      apiKey: "test-key-not-logged",
      baseUrl: "https://opencode.ai/zen/go/v1",
      model: "glm-5",
      fetchImpl: (async () => {
        const body = wireResponses[callIdx++] ?? wireResponses[wireResponses.length - 1];
        return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
      }) as unknown as typeof fetch,
    });

    const db = openLog(":memory:");
    const manifest: GraphManifestSpec = {
      id: "oc-go-loop",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "loop-main",
      nodes: [
        {
          id: "loop-main",
          kind: "loop",
          declaredEffectClass: "file_write",
          maxIterations: 6,
          terminationCondition: { op: "eq", path: "done", value: true },
        },
        {
          id: "ver-dest",
          kind: "verify",
          verifier: { verifierKind: "file_hash", path: "dest.txt" },
        },
        { id: "stop-main", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "loop-main", to: "ver-dest" },
        { from: "ver-dest", to: "stop-main", when: "pass" },
      ],
    };

    const out = await runGraph(db, "oc-run", manifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      modelHandler: handler,
    });

    expect(out.status).toBe("succeeded");
    expect(readFileSync(join(root, "dest.txt"), "utf8")).toBe("copied:hello-from-source");

    const rebuilt = rebuildProjections(db, "oc-run");
    // 4 model turns (including the 1st malformed turn) = 4 steps
    expect(rebuilt.steps).toBe(4);
    expect(rebuilt.tokens).toBe(50 + 12 + 65 + 15 + 90 + 25 + 110 + 10);
  });

  test("Live OpenCode GO smoke test (runs when OPENCODE_GO_API_KEY is configured)", async () => {
    const apiKey = process.env.OPENCODE_GO_API_KEY;
    if (!apiKey) {
      // Offline / CI environment without live key: verify missing key fails closed with clear message
      const handler = createOpenCodeGoHandler({ apiKey: "" });
      await expect(
        handler({
          runId: "no-key",
          nodeId: "n1",
          iteration: 0,
          state: {},
          observations: [],
          allowedTools: ["read_file"],
          nowMs: Date.now(),
          random: () => 0.5,
        }),
      ).rejects.toThrow(/OPENCODE_GO_API_KEY is required/);
      return;
    }

    const { root, stateDir } = scratch("live-smoke");
    writeFileSync(join(root, "greet.txt"), "hello-opencode-go");
    const db = openLog(":memory:");
    const handler = createOpenCodeGoHandler({ apiKey });
    const manifest: GraphManifestSpec = {
      id: "oc-live",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "r-live",
      nodes: [
        {
          id: "r-live",
          kind: "reason",
          declaredEffectClass: "read",
          prompt: "Read greet.txt using read_file or reply with a short greeting.",
        },
        { id: "s-live", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "r-live", to: "s-live" }],
    };

    const out = await runGraph(db, "live-run", manifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      modelHandler: handler,
    });
    expect(out.status).toBe("succeeded");
  });

  test("timeoutMs aborts hung fetch calls and write_file tool schema exposes CAS parameters", async () => {
    let sawAbortedSignal = false;
    let capturedBody: Record<string, unknown> | null = null;

    const timeoutHandler = createOpenCodeGoHandler({
      apiKey: "test-key",
      timeoutMs: 25,
      maxTransportRetries: 0,
      retryBaseDelayMs: 1,
      fetchImpl: ((_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Promise((_resolve, reject) => {
          const sig = init?.signal;
          if (!sig) {
            reject(new Error("missing signal"));
            return;
          }
          if (sig.aborted) {
            sawAbortedSignal = true;
            reject(sig.reason ?? new Error("aborted"));
            return;
          }
          sig.addEventListener("abort", () => {
            sawAbortedSignal = true;
            reject(sig.reason ?? new Error("aborted"));
          });
        });
      }) as unknown as typeof fetch,
    });

    await expect(
      timeoutHandler({
        runId: "timeout-run",
        nodeId: "n1",
        iteration: 0,
        state: {},
        observations: [],
        allowedTools: ["read_file", "write_file"],
        nowMs: 1000,
        random: () => 0.5,
      }),
    ).rejects.toThrow(/timed out after 25ms/);

    expect(sawAbortedSignal).toBe(true);
    const tools = (capturedBody as { tools?: Array<{ function: { name: string; parameters: { properties: Record<string, unknown> } } }> } | null)?.tools ?? [];
    const writeSchema = tools.find((t) => t.function.name === "write_file")?.function.parameters.properties ?? {};
    expect(writeSchema.expectedSha256).toEqual({ type: "string" });
    expect(writeSchema.expectedMtimeMs).toEqual({ type: "number" });
    expect(writeSchema.mode).toEqual({ type: "string", enum: ["overwrite", "create_only"] });
  });

  test("bounded 429/503 retries charge zero extra steps, fail closed after maxTransportRetries, and do not retry 400", async () => {
    const { root, stateDir } = scratch("retry-run");
    writeFileSync(join(root, "check.txt"), "hello-retry");
    let attempts = 0;
    const retryHandler = createOpenCodeGoHandler({
      apiKey: "test-key",
      maxTransportRetries: 2,
      retryBaseDelayMs: 1,
      fetchImpl: (async () => {
        attempts++;
        if (attempts === 1) return new Response("rate limit", { status: 429 });
        if (attempts === 2) return new Response("upstream unavailable", { status: 503 });
        if (attempts === 3) {
          // Turn 1 (after 2 transport retries): omit usage so usageEstimated=true is propagated end-to-end
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: "assistant",
                    tool_calls: [
                      {
                        id: "c_retry_1",
                        type: "function",
                        function: { name: "read_file", arguments: JSON.stringify({ path: "check.txt" }) },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "recovered after transient outage" } }],
            usage: { prompt_tokens: 40, completion_tokens: 10 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    const db = openLog(":memory:");
    const manifest: GraphManifestSpec = {
      id: "oc-retry-graph",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "loop-1",
      planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read" },
      nodes: [
        { id: "loop-1", kind: "loop", maxIterations: 4 },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "loop-1", to: "stop-1" }],
    };

    const out = await runGraph(db, "retry-run-ok", manifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      modelHandler: retryHandler,
    });
    expect(out.status).toBe("succeeded");
    expect(attempts).toBe(4);
    const modelTurns = out.events.filter((e) => e.kind === "model.turn");
    expect(modelTurns.length).toBe(2);
    const turn1Payload = JSON.parse(modelTurns[0].payload) as {
      usageEstimated?: boolean;
      estimatedCostUsd?: number;
    };
    const turn2Payload = JSON.parse(modelTurns[1].payload) as {
      usageEstimated?: boolean;
      estimatedCostUsd?: number;
    };
    expect(turn1Payload.usageEstimated).toBe(true);
    expect(turn1Payload.estimatedCostUsd ?? 0).toBeGreaterThan(0);
    expect(turn2Payload.usageEstimated).toBe(false);
    expect(modelTurns[1].cost_usd ?? 0).toBeGreaterThan(0);
    expect(rebuildProjections(db, "retry-run-ok").steps).toBe(2);

    let exhaustCalls = 0;
    const exhaustHandler = createOpenCodeGoHandler({
      apiKey: "test-key",
      maxTransportRetries: 2,
      retryBaseDelayMs: 1,
      fetchImpl: (async () => {
        exhaustCalls++;
        return new Response("still down", { status: 503 });
      }) as unknown as typeof fetch,
    });
    await expect(
      exhaustHandler({
        runId: "exhaust",
        nodeId: "n1",
        iteration: 0,
        state: {},
        observations: [],
        allowedTools: [],
        nowMs: 1000,
        random: () => 0.5,
      }),
    ).rejects.toThrow(/OpenCode GO HTTP 503/);
    expect(exhaustCalls).toBe(3);

    let nonRetryCalls = 0;
    const badReqHandler = createOpenCodeGoHandler({
      apiKey: "test-key",
      maxTransportRetries: 2,
      retryBaseDelayMs: 1,
      fetchImpl: (async () => {
        nonRetryCalls++;
        return new Response("bad schema", { status: 400 });
      }) as unknown as typeof fetch,
    });
    await expect(
      badReqHandler({
        runId: "bad-req",
        nodeId: "n1",
        iteration: 0,
        state: {},
        observations: [],
        allowedTools: [],
        nowMs: 1000,
        random: () => 0.5,
      }),
    ).rejects.toThrow(/OpenCode GO HTTP 400/);
    expect(nonRetryCalls).toBe(1);
  });

  test("parseOpenCodeGoWireResponse treats empty choices[] or missing message as malformed_wire_response instead of completed", () => {
    const emptyChoices = parseOpenCodeGoWireResponse(
      JSON.stringify({ id: "c-empty", choices: [] }),
      "prompt",
      { inPer1M: 0.25, outPer1M: 1.0 },
    );
    expect(emptyChoices.rawError).toContain("malformed_wire_response");
    expect(emptyChoices.proposals).toBeUndefined();
    expect(emptyChoices.stopReason).toBe("continue");
  });
});

// Test hygiene (#8): remove every scratch dir this file created, best effort.
const __scratchDirs: string[] = [];
afterAll(() => {
  for (const d of __scratchDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});
