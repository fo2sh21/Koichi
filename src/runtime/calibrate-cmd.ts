import { deriveProfile } from "../calibrate/derive.ts";
import { writeCalibratedProfile } from "../calibrate/profile-store.ts";
import { cacheReuseProbe } from "../calibrate/probes/cache-reuse.ts";
import { effectiveContextProbe } from "../calibrate/probes/effective-context.ts";
import { longArgumentProbe } from "../calibrate/probes/long-argument.ts";
import { maxTokensProbe } from "../calibrate/probes/max-tokens.ts";
import { parallelProbe } from "../calibrate/probes/parallel.ts";
import { serverTypeProbe } from "../calibrate/probes/server-type.ts";
import { streamToolsProbe } from "../calibrate/probes/stream-tools.ts";
import { toolCallProbe } from "../calibrate/probes/tool-call.ts";
import { toolChoiceRequiredProbe } from "../calibrate/probes/tool-choice-required.ts";
import { usageFieldsProbe } from "../calibrate/probes/usage-fields.ts";
import { runProbes } from "../calibrate/runner.ts";
import type { Probe, ProbeContext, ProbeResult } from "../calibrate/types.ts";
import { resolveBaseUrlEnv } from "../providers/profiles.ts";
import { loadCliConfigOrError } from "./cli-config.ts";
import { sanitizedWriteErr, sanitizeCliText } from "./cli-sanitize.ts";
import { profileFor } from "./provider-registry.ts";

export const CALIBRATE_USAGE = "usage: cli.ts calibrate <provider> [--model <id>] [--context-tokens <n>]";

const FOLLOWUP_PROBES: readonly Probe[] = [
  serverTypeProbe,
  toolCallProbe,
  streamToolsProbe,
  parallelProbe,
  toolChoiceRequiredProbe,
  longArgumentProbe,
  usageFieldsProbe,
  cacheReuseProbe,
  effectiveContextProbe,
];

export interface CalibrateCommandOptions {
  stateDir: string;
  projectRoot: string;
  knownTools: ReadonlySet<string>;
  provider?: string;
  model?: string;
  contextTokens?: number;
  fetch?: typeof fetch;
  nowMs?: () => number;
  timeoutMs?: number;
  writeErr?: (line: string) => void;
}

function formatProbeLine(name: string, result: ProbeResult): string {
  return result.detail ? `${name}: ${result.status} ${result.detail}` : `${name}: ${result.status}`;
}

export async function runCalibrateCommand(
  opts: CalibrateCommandOptions,
): Promise<{ exitCode: number; output: string }> {
  const providerName = opts.provider?.trim();
  if (!providerName) {
    return { exitCode: 2, output: CALIBRATE_USAGE };
  }
  if (opts.contextTokens !== undefined && (!Number.isFinite(opts.contextTokens) || opts.contextTokens <= 0)) {
    return { exitCode: 2, output: CALIBRATE_USAGE };
  }

  const writeErr = sanitizedWriteErr(opts.writeErr);
  const loadedConfig = loadCliConfigOrError(opts.stateDir, opts.projectRoot, opts.knownTools);
  if (!loadedConfig.ok) return { exitCode: loadedConfig.exitCode, output: loadedConfig.output };
  const { op } = loadedConfig;
  for (const w of op.warnings) writeErr(w);

  const cfg = op.providers && Object.hasOwn(op.providers, providerName) ? op.providers[providerName] : undefined;
  const profile = profileFor(providerName, cfg);
  if (profile.wire === "anthropic") {
    return {
      exitCode: 2,
      output: sanitizeCliText(`calibrate does not support "${providerName}": its probes speak Chat Completions, not Anthropic Messages`),
    };
  }
  const apiKey = (profile.apiKeyEnv ? process.env[profile.apiKeyEnv] : undefined) || cfg?.apiKey;
  if (profile.keyRequired && !apiKey) {
    const missing = profile.apiKeyEnv ? `${profile.apiKeyEnv} is not set; ` : "";
    const hint = `set ${profile.apiKeyEnv ? `${profile.apiKeyEnv} or ` : ""}providers.${providerName}.apiKey`;
    return {
      exitCode: 2,
      output: sanitizeCliText(`provider "${providerName}" has no API key: ${missing}${hint}`),
    };
  }

  const baseUrl = (providerName === "opencode-go" ? resolveBaseUrlEnv() : undefined) ?? cfg?.baseUrl ?? profile.baseUrl;
  const model =
    opts.model !== undefined
      ? opts.model
      : (providerName === "opencode-go" ? process.env.OPENCODE_GO_MODEL : undefined) ||
        cfg?.model ||
        profile.defaultModel;
  if (!model) {
    return { exitCode: 2, output: CALIBRATE_USAGE };
  }

  writeErr(`calibrating ${providerName}/${model}: sending about 12 small requests to ${providerName}/${model}`);

  const ctx: ProbeContext = {
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
    model,
    fetch: opts.fetch ?? globalThis.fetch,
    nowMs: opts.nowMs ?? Date.now,
    timeoutMs: opts.timeoutMs ?? 30_000,
    ...(opts.contextTokens !== undefined ? { contextProbeTokens: opts.contextTokens } : {}),
  };

  const firstReport = await runProbes(ctx, [maxTokensProbe]);
  const maxRes = firstReport.results[maxTokensProbe.name];
  const maxTokensField = maxRes?.status === "pass" ? maxRes.observed?.maxTokensField : undefined;
  const nextCtx: ProbeContext =
    maxTokensField === "max_tokens" || maxTokensField === "max_completion_tokens"
      ? { ...ctx, maxTokensField }
      : ctx;

  const restReport = await runProbes(nextCtx, FOLLOWUP_PROBES);
  const results: Record<string, ProbeResult> = {
    ...firstReport.results,
    ...restReport.results,
  };
  const report = {
    probedAt: restReport.probedAt,
    results,
  };

  const lines = Object.entries(report.results).map(([name, res]) => formatProbeLine(name, res));
  const allErrored = Object.values(report.results).every((res) => res.status === "error");
  if (allErrored) {
    return { exitCode: 1, output: sanitizeCliText(lines.join("\n")) };
  }

  const derived = deriveProfile(report);
  const filePath = writeCalibratedProfile(opts.stateDir, providerName, model, {
    baseUrl,
    probedAt: report.probedAt,
    fields: derived.fields,
    observed: derived.observed,
    results: report.results,
  });

  lines.push(`fields: ${JSON.stringify(derived.fields)}`);
  lines.push(`profile: ${filePath}`);
  return { exitCode: 0, output: sanitizeCliText(lines.join("\n")) };
}
