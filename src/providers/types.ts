import type { AssistantBlockKind, ReasoningBlock, ReasoningField, TranscriptToolCall } from "../core/transcript.ts";
import type { GraphManifestSpec } from "../graph/nodes.ts";

/** Posted unchanged by the provider, so its hash proves what was sent. */
export interface CompiledRequest {
  body: Record<string, unknown>;
  /** Non-secret only: credentials are added by the provider. */
  headers?: Record<string, string>;
  /** Tool names the request offered: the JSON fallbacks only turn text into a call for one of these. */
  toolNames: readonly string[];
}

export type FinishReason = "stop" | "tool_calls" | "length" | "content_filter" | "other";

export type HealCause = "max_tokens_field" | "reasoning_effort" | "stream_options" | "stalled";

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

export interface FallbackHop {
  from: string;
  to: string;
  /** Set only when the next entry overrides the request's model. */
  model?: string;
  kind: ProviderErrorKind;
  status?: number;
}

export type PriceSource = "provider" | "config" | "catalog" | "snapshot";

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  providerCostUsd?: number;
  listCostUsd?: number;
  allowanceUsd?: number;
  billingSource?: string;
  priceUsd?: number | null;
  priceSource?: PriceSource;
}

// No wire parser may produce this: it lets a scripted turn steer the kernel in ways a real model turn cannot.
export interface StubControl {
  stopReason?: "completed" | "continue";
  emitSubgraph?: GraphManifestSpec;
}

export type StreamEvent =
  | { type: "stub_control"; control: StubControl }
  | { type: "degraded"; cause: HealCause }
  | ({ type: "fallback" } & FallbackHop)
  | { type: "text"; delta: string; block?: number }
  | { type: "reasoning"; field: ReasoningField; delta: string; block?: number; signature?: string; redactedData?: string }
  | { type: "tool_call"; index: number; id?: string; name?: string; argsDelta?: string; args?: unknown }
  | { type: "usage"; usage: Usage }
  | { type: "finish"; reason: FinishReason; rawReason?: string }
  | {
      type: "error";
      kind: ProviderErrorKind;
      message: string;
      status?: number;
      fallbackEligible: boolean;
      attempts: number;
      retryAfterMs?: number;
    };

export type PassBackRule = "required" | "omit-as-run" | "none";

export type WireProtocol = "openai" | "anthropic";

export interface ProviderCapabilities {
  streaming: boolean;
  streamingToolCalls: boolean;
  passBack: PassBackRule;
  /** Absent means "openai". */
  wire?: WireProtocol;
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
  raw?: string;
  truncated?: boolean;
}

export interface CallOrderEntry {
  kind: "call" | "broken";
  idx: number;
}

export interface AssembledResponse {
  text: string;
  reasoning: ReasoningBlock[];
  toolCalls: TranscriptToolCall[];
  brokenCalls: BrokenToolCall[];
  order?: AssistantBlockKind[];
  assistantLayout?: { calls: CallOrderEntry[]; order: AssistantBlockKind[] };
  finishReason: FinishReason;
  /** finish_reason length: never a completed answer; a partial call is dropped, not an error. */
  truncated: boolean;
  /** The partial call that was dropped. The name is set only when it is a tool the request offered. */
  cutCall?: { name?: string };
  usage?: Usage;
  parsedVia: ParsedVia;
  degraded: HealCause[];
  fallbacks: FallbackHop[];
  error?: Extract<StreamEvent, { type: "error" }>;
  stubControl?: StubControl;
}
