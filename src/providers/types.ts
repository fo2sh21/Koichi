/**
 * M1.2 provider boundary. A provider turns one compiled request into a stream of events; the
 * assembler (assemble.ts) turns the stream into one whole response. Nothing here touches the log.
 */
import type { ReasoningBlock, TranscriptToolCall } from "../core/transcript.ts";

/**
 * The exact request a provider sends, minus credentials and transport. The compiler (M1.3) builds
 * `body` per dialect; the provider posts it unchanged so its hash proves what was sent.
 */
export interface CompiledRequest {
  body: Record<string, unknown>;
  /** Non-secret headers the dialect needs, e.g. x-opencode-session. Credentials are added by the provider. */
  headers?: Record<string, string>;
  /** Tool names the request offered: the JSON fallbacks only turn text into a call for one of these. */
  toolNames: readonly string[];
}

export type FinishReason = "stop" | "tool_calls" | "length" | "content_filter" | "other";

/** Why a request failed for good. `retryable` errors were retried inside the provider and ran out. */
export type ProviderErrorKind =
  | "missing_key"
  | "bad_request"
  | "auth"
  | "spend_limit"
  | "unsupported"
  | "rate_limited"
  | "server"
  | "network"
  | "timeout"
  | "aborted"
  | "malformed_response";

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  /** The provider's own reported cost, when it sends one (Go's usage.cost). */
  providerCostUsd?: number;
}

export type StreamEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; field: "reasoning_content" | "reasoning"; delta: string }
  | { type: "tool_call"; index: number; id?: string; name?: string; argsDelta?: string; args?: unknown }
  | { type: "usage"; usage: Usage }
  | { type: "finish"; reason: FinishReason; rawReason?: string }
  | {
      type: "error";
      kind: ProviderErrorKind;
      message: string;
      status?: number;
      /** True when another provider in the fallback list could reasonably succeed. */
      fallbackEligible: boolean;
      attempts: number;
    };

export type PassBackRule = "required" | "omit-as-run" | "none";

export interface ProviderCapabilities {
  streaming: boolean;
  streamingToolCalls: boolean;
  passBack: PassBackRule;
}

export interface Provider {
  id: string;
  capabilities: ProviderCapabilities;
  send(req: CompiledRequest, signal: AbortSignal): AsyncIterable<StreamEvent>;
}

export type ParsedVia = "none" | "native" | "xml_content" | "xml_reasoning" | "tool_request" | "fenced_json" | "bare_json";

export interface BrokenToolCall {
  id: string;
  idGenerated: boolean;
  name?: string;
  error: string;
}

/** One completed model response, assembled from its stream and parsed for tool calls. */
export interface AssembledResponse {
  text: string;
  reasoning: ReasoningBlock[];
  toolCalls: TranscriptToolCall[];
  brokenCalls: BrokenToolCall[];
  finishReason: FinishReason;
  /** finish_reason length: never a completed answer (#12c); a partial call is dropped, not an error. */
  truncated: boolean;
  usage?: Usage;
  parsedVia: ParsedVia;
  error?: Extract<StreamEvent, { type: "error" }>;
}
