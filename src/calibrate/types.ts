import type { DialectProfile } from "../providers/profiles.ts";

export interface ProbeContext {
  baseUrl: string;
  apiKey?: string;
  model: string;
  fetch: typeof fetch;
  nowMs: () => number;
  timeoutMs: number;
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  contextProbeTokens?: number;
}

export type ProbeStatus = "pass" | "fail" | "unsupported" | "error";

export interface ProbeResult {
  status: ProbeStatus;
  detail?: string;
  observed?: Record<string, unknown>;
}

export interface Probe {
  name: string;
  run(ctx: ProbeContext): Promise<ProbeResult>;
}

export interface CalibrationReport {
  probedAt: string;
  results: Record<string, ProbeResult>;
}

export type CalibratedFields = Partial<
  Pick<DialectProfile, "maxTokensField" | "streaming" | "streamingToolCalls" | "includeUsage" | "cachedInsideInput">
>;
