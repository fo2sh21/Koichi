import { describe, test, expect } from "bun:test";
import { createOpenCodeGoHandler, parseOpenCodeGoWireResponse } from "../src/runtime/opencode-go.ts";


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

  test("bounded 503 retries fail closed after maxTransportRetries, and 400 is not retried", async () => {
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
