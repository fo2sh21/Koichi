import type { CalibratedFields, CalibrationReport } from "./types.ts";

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface DerivedProfile {
  fields: CalibratedFields;
  observed: Record<string, unknown>;
}

export function deriveProfile(report: CalibrationReport): DerivedProfile {
  const fields: CalibratedFields = {};
  const observed: Record<string, unknown> = {};

  for (const result of Object.values(report.results)) {
    const obs = result.observed;
    if (!obs || typeof obs !== "object" || Array.isArray(obs)) continue;

    for (const [key, value] of Object.entries(obs)) {
      if (UNSAFE_KEYS.has(key)) continue;
      observed[key] = value;
    }

    if (result.status !== "pass") continue;

    if (obs.maxTokensField === "max_tokens" || obs.maxTokensField === "max_completion_tokens") {
      fields.maxTokensField = obs.maxTokensField;
    }
    if (typeof obs.streaming === "boolean") {
      fields.streaming = obs.streaming;
    }
    if (typeof obs.streamingToolCalls === "boolean") {
      fields.streamingToolCalls = obs.streamingToolCalls;
    }
    if (typeof obs.includeUsage === "boolean") {
      fields.includeUsage = obs.includeUsage;
    } else if (typeof obs.streamUsage === "boolean") {
      fields.includeUsage = obs.streamUsage;
    }
    if (typeof obs.cachedInsideInput === "boolean") {
      fields.cachedInsideInput = obs.cachedInsideInput;
    }
  }

  return { fields, observed };
}
