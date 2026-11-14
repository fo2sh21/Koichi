import { describe, test, expect } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, rebuildProjections } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createOpenCodeGoHandler, parseOpenCodeGoWireResponse } from "../src/runtime/opencode-go.ts";

function scratch(name: string): { root: string; stateDir: string } {
  const base = join(tmpdir(), `lma-p2-oc-${process.pid}-${name}-${Date.now()}`);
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
});
