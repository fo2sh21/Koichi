import type { ModelToolProposal, ModelTurnHandler, ModelTurnInput, ModelTurnResponse } from "../graph/nodes.ts";

export interface OpenCodeGoConfig {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  inputCostPer1MTokensUsd?: number;
  outputCostPer1MTokensUsd?: number;
  timeoutMs?: number;
  maxTransportRetries?: number;
  retryBaseDelayMs?: number;
  fetchImpl?: typeof fetch;
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function sleepDelay(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface WireToolCall {
  id?: string;
  type?: string;
  function?: {
    name?: string;
    arguments?: string | Record<string, unknown>;
  };
}

interface WireChatResponse {
  choices?: {
    message?: {
      role?: string;
      content?: string | null;
      tool_calls?: WireToolCall[];
    };
    finish_reason?: string;
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: {
    message?: string;
  };
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / 4));
}

export function parseOpenCodeGoWireResponse(
  rawBody: string,
  promptText: string,
  pricing: { inPer1M: number; outPer1M: number },
): ModelTurnResponse {
  let parsed: WireChatResponse;
  try {
    parsed = JSON.parse(rawBody) as WireChatResponse;
  } catch (e) {
    const estIn = estimateTokens(promptText);
    const estOut = estimateTokens(rawBody);
    return {
      rawError: `invalid_json_response: ${e instanceof Error ? e.message : String(e)}`,
      stopReason: "continue",
      tokensIn: estIn,
      tokensOut: estOut,
      estimatedCostUsd: (estIn * pricing.inPer1M + estOut * pricing.outPer1M) / 1_000_000,
      usageEstimated: true,
    };
  }

  if (parsed.error?.message) {
    const estIn = estimateTokens(promptText);
    return {
      rawError: `provider_error: ${parsed.error.message}`,
      stopReason: "continue",
      tokensIn: estIn,
      tokensOut: 0,
      estimatedCostUsd: (estIn * pricing.inPer1M) / 1_000_000,
      usageEstimated: true,
    };
  }

  const choice = parsed.choices?.[0];
  const msg = choice?.message;
  const content = typeof msg?.content === "string" ? msg.content : "";

  const hasExactUsage =
    typeof parsed.usage?.prompt_tokens === "number" &&
    typeof parsed.usage?.completion_tokens === "number";

  const tokensIn = hasExactUsage ? parsed.usage!.prompt_tokens! : estimateTokens(promptText);
  const tokensOut = hasExactUsage
    ? parsed.usage!.completion_tokens!
    : estimateTokens(content + JSON.stringify(msg?.tool_calls ?? []));
  const estimatedCostUsd = (tokensIn * pricing.inPer1M + tokensOut * pricing.outPer1M) / 1_000_000;

  const proposals: ModelToolProposal[] = [];
  const errors: string[] = [];

  if (!choice || !msg) {
    errors.push("malformed_wire_response: missing choices[0].message");
  }

  if (Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0) {
    for (const tc of msg.tool_calls) {
      const fnName = tc.function?.name;
      const rawArgs = tc.function?.arguments;
      if (typeof fnName !== "string" || fnName.length === 0) {
        errors.push("malformed_tool_call: missing function.name");
        continue;
      }
      if (typeof rawArgs === "string") {
        try {
          const parsedArgs = JSON.parse(rawArgs);
          if (typeof parsedArgs !== "object" || parsedArgs === null || Array.isArray(parsedArgs)) {
            errors.push(`malformed_tool_args for ${fnName}: arguments must be a JSON object`);
          } else {
            proposals.push({ tool: fnName, args: parsedArgs });
          }
        } catch (e) {
          errors.push(`malformed_tool_args for ${fnName}: ${e instanceof Error ? e.message : String(e)}`);
        }
      } else if (typeof rawArgs === "object" && rawArgs !== null && !Array.isArray(rawArgs)) {
        proposals.push({ tool: fnName, args: rawArgs });
      } else {
        errors.push(`malformed_tool_args for ${fnName}: missing arguments object`);
      }
    }
  }

  // Reasoning starvation: the token cap was hit before any answer or tool call came out.
  // A truncated non-empty answer is not flagged here: retrying it would repeat a paid turn up to
  // the failure cap; continuation/fatal-error handling is M1 work.
  if (choice?.finish_reason === "length" && proposals.length === 0 && content.trim() === "") {
    errors.push("truncated: finish_reason=length");
  }
  const rawError = errors.length > 0 ? errors.join("; ") : undefined;

  if (content.includes("[ABSTAIN]")) {
    return {
      finalAnswer: content,
      stopReason: "abstain",
      tokensIn,
      tokensOut,
      estimatedCostUsd,
      usageEstimated: !hasExactUsage,
    };
  }

  const stopReason: ModelTurnResponse["stopReason"] =
    rawError || proposals.length > 0 ? "continue" : "completed";

  return {
    proposals: proposals.length > 0 ? proposals : undefined,
    finalAnswer: content.length > 0 ? content : undefined,
    stopReason,
    rawError,
    tokensIn,
    tokensOut,
    estimatedCostUsd,
    usageEstimated: !hasExactUsage,
  };
}

let warnedDeprecatedApiBase = false;

/**
 * `OPENCODE_GO_BASE_URL` is canonical. `OPENCODE_GO_API_BASE` is a deprecated alias
 * (it was the name documented in dev/.env); it is honored, with a one-time warning,
 * only when the canonical variable is unset.
 */
export function resolveBaseUrlEnv(env: Record<string, string | undefined> = process.env): string | undefined {
  if (env.OPENCODE_GO_BASE_URL) return env.OPENCODE_GO_BASE_URL;
  if (env.OPENCODE_GO_API_BASE) {
    if (!warnedDeprecatedApiBase) {
      warnedDeprecatedApiBase = true;
      console.warn("OPENCODE_GO_API_BASE is deprecated; use OPENCODE_GO_BASE_URL");
    }
    return env.OPENCODE_GO_API_BASE;
  }
  return undefined;
}

export function createOpenCodeGoHandler(cfg: OpenCodeGoConfig = {}): ModelTurnHandler {
  const apiKey = cfg.apiKey ?? process.env.OPENCODE_GO_API_KEY ?? "";
  const baseUrl = (cfg.baseUrl ?? resolveBaseUrlEnv() ?? "https://opencode.ai/zen/go/v1").replace(
    /\/+$/,
    "",
  );
  const model = cfg.model ?? process.env.OPENCODE_GO_MODEL ?? "glm-5";
  const inPer1M = cfg.inputCostPer1MTokensUsd ?? 0.25;
  const outPer1M = cfg.outputCostPer1MTokensUsd ?? 1.0;
  const timeoutMs = cfg.timeoutMs ?? 60_000;
  const maxTransportRetries = Math.max(0, Math.floor(cfg.maxTransportRetries ?? 2));
  const retryBaseDelayMs = Math.max(0, cfg.retryBaseDelayMs ?? 100);
  const fetchFn = cfg.fetchImpl ?? fetch;

  return async (input: ModelTurnInput): Promise<ModelTurnResponse> => {
    if (!apiKey) {
      throw new Error("OPENCODE_GO_API_KEY is required for live OpenCode GO model turns");
    }

    const systemMessage =
      "You are a precision coding agent running inside a deterministic kernel harness. Propose tools when needed, or reply with your final answer when complete. Reply with [ABSTAIN] if a task is impossible or unsafe.";
    const userPayload = JSON.stringify({
      prompt: input.prompt ?? "Complete the task.",
      iteration: input.iteration,
      state: input.state,
      observations: input.observations,
    });

    const toolSchemas = input.allowedTools.map((name) => {
      if (name === "read_file") {
        return {
          type: "function",
          function: {
            name: "read_file",
            description: "Read a UTF-8 text file inside the project workspace.",
            parameters: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            },
          },
        };
      }
      if (name === "write_file") {
        return {
          type: "function",
          function: {
            name: "write_file",
            description: "Atomically write a UTF-8 text file.",
            parameters: {
              type: "object",
              properties: {
                path: { type: "string" },
                content: { type: "string" },
                mode: { type: "string", enum: ["overwrite", "create_only"] },
                expectedSha256: { type: "string" },
                expectedMtimeMs: { type: "number" },
              },
              required: ["path", "content"],
            },
          },
        };
      }
      return {
        type: "function",
        function: {
          name,
          description: `Execute tool ${name}`,
          parameters: { type: "object", properties: {} },
        },
      };
    });

    const requestBody = JSON.stringify({
      model,
      messages: [
        { role: "system", content: systemMessage },
        { role: "user", content: userPayload },
      ],
      ...(toolSchemas.length > 0 ? { tools: toolSchemas } : {}),
      temperature: 0,
    });

    let lastErr: Error | null = null;
    for (let attempt = 0; attempt <= maxTransportRetries; attempt++) {
      const controller = new AbortController();
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              controller.abort(new Error(`OpenCode GO request timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : null;
      try {
        const res = await fetchFn(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: requestBody,
          signal: controller.signal,
        });

        const rawText = await res.text();
        if (!res.ok) {
          const httpErr = new Error(`OpenCode GO HTTP ${res.status}: ${rawText.slice(0, 256)}`);
          if (isRetryableHttpStatus(res.status) && attempt < maxTransportRetries) {
            lastErr = httpErr;
            await sleepDelay(retryBaseDelayMs * 2 ** attempt);
            continue;
          }
          throw httpErr;
        }

        return parseOpenCodeGoWireResponse(rawText, requestBody, { inPer1M, outPer1M });
      } catch (err) {
        const normalizedErr =
          err instanceof Error
            ? err
            : new Error(`OpenCode GO transport error: ${String(err)}`);
        // Non-retryable HTTP 4xx (other than 429) already threw directly without hitting retry loop
        if (normalizedErr.message.startsWith("OpenCode GO HTTP ") && attempt >= maxTransportRetries) {
          throw normalizedErr;
        }
        const isNonRetryableHttp =
          normalizedErr.message.startsWith("OpenCode GO HTTP ") &&
          !/^OpenCode GO HTTP (?:429|5\d\d):/.test(normalizedErr.message);
        if (isNonRetryableHttp || attempt >= maxTransportRetries) {
          throw normalizedErr;
        }
        lastErr = normalizedErr;
        await sleepDelay(retryBaseDelayMs * 2 ** attempt);
      } finally {
        if (timer !== null) {
          clearTimeout(timer);
        }
      }
    }

    throw lastErr ?? new Error("OpenCode GO transport failed after bounded retries");
  };
}
