import type { QuotaConfig } from "../../config/operator.ts";
import type { QuotaReading, QuotaWindow } from "../../providers/quota-types.ts";
import { fetchQuotaJson, isRecord, quotaErrorReading } from "./http.ts";

const SOURCE = "copilot";
const USAGE_URL = "https://api.github.com/copilot_internal/user";
const API_VERSION = "2025-04-01";
const MISSING_TOKEN_HINT = "set GITHUB_COPILOT_TOKEN or quota.sources.copilot.token";
const AUTH_HINT = "GitHub token rejected";

const SNAPSHOT_KEYS = [
  ["premium_interactions", "premium"],
  ["chat", "chat"],
] as const;

export interface ReadCopilotQuotaDeps {
  fetch?: typeof fetch;
  nowMs?: () => number;
  env?: Record<string, string | undefined>;
  config?: QuotaConfig;
  timeoutMs?: number;
}

function resolveCopilotToken(
  env: Record<string, string | undefined>,
  config?: QuotaConfig,
): string | null {
  const fromEnv = env.GITHUB_COPILOT_TOKEN;
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) {
    return fromEnv;
  }
  const sourceCfg = config?.sources && Object.hasOwn(config.sources, SOURCE) ? config.sources[SOURCE] : undefined;
  const fromConfig = sourceCfg?.token;
  if (typeof fromConfig === "string" && fromConfig.trim().length > 0) {
    return fromConfig;
  }
  return null;
}

function parseResetsAt(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

export function parseCopilotQuota(body: unknown): QuotaWindow[] | null {
  if (!isRecord(body) || !isRecord(body.quota_snapshots)) {
    return null;
  }

  const snapshots = body.quota_snapshots;
  const resetsAt = parseResetsAt(body.quota_reset_date);
  const windows: QuotaWindow[] = [];

  for (const [snapshotKey, id] of SNAPSHOT_KEYS) {
    const raw = Object.hasOwn(snapshots, snapshotKey) ? snapshots[snapshotKey] : undefined;
    if (!isRecord(raw)) continue;
    if (raw.unlimited === true) continue;
    if (typeof raw.percent_remaining !== "number" || !Number.isFinite(raw.percent_remaining)) continue;
    const percent = Math.min(100, Math.max(0, 100 - raw.percent_remaining));
    const limited = percent >= 100;

    windows.push({
      id,
      percent,
      resetsAt,
      limited,
      confidence: "reported",
    });
  }

  return windows.length > 0 ? windows : null;
}

export async function readCopilotQuota(deps: ReadCopilotQuotaDeps = {}): Promise<QuotaReading> {
  const nowMs = deps.nowMs ?? Date.now;
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetch ?? globalThis.fetch;

  const token = resolveCopilotToken(env, deps.config);
  if (!token) {
    return quotaErrorReading(SOURCE, nowMs(), "auth", undefined, MISSING_TOKEN_HINT);
  }

  const fetched = await fetchQuotaJson({
    source: SOURCE,
    fetch: fetchImpl,
    url: USAGE_URL,
    method: "GET",
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/json",
      "X-Github-Api-Version": API_VERSION,
    },
    nowMs,
    timeoutMs: deps.timeoutMs,
    mapStatus: (status) => (status === 401 || status === 403 ? "auth" : null),
    hintFor: (kind) => (kind === "auth" ? AUTH_HINT : undefined),
  });
  if (!fetched.ok) return fetched.reading;

  const windows = parseCopilotQuota(fetched.body);
  if (!windows) {
    return quotaErrorReading(SOURCE, nowMs(), "malformed");
  }

  return {
    source: SOURCE,
    fetchedAtMs: nowMs(),
    windows,
  };
}
