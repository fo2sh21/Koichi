import type { QuotaReading, QuotaWindow } from "../../providers/quota-types.ts";
import { fetchQuotaJson, isRecord, quotaErrorReading, type QuotaHttpDeps } from "./http.ts";

const DEFAULT_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
const SOURCE = "opencode-go";
const WINDOW_ORDER = ["rolling", "weekly", "monthly"] as const;

export interface ReadGoQuotaDeps extends QuotaHttpDeps {
  orgId?: string;
}

export function parseGoUsage(body: unknown): QuotaWindow[] | null {
  if (!isRecord(body) || !isRecord(body.usage)) return null;
  const usage = body.usage;
  const windows: QuotaWindow[] = [];

  for (const id of WINDOW_ORDER) {
    if (!Object.hasOwn(usage, id)) continue;
    const raw = usage[id];
    if (!isRecord(raw)) continue;
    if (typeof raw.percent !== "number" || !Number.isFinite(raw.percent)) continue;
    const percent = Math.min(100, Math.max(0, raw.percent));
    const limited = raw.status === "rate-limited" || percent >= 100;
    const resetsAt = typeof raw.resetsAt === "string" && Number.isFinite(Date.parse(raw.resetsAt)) ? raw.resetsAt : null;
    windows.push({ id, percent, resetsAt, limited, confidence: "reported" });
  }

  return windows.length > 0 ? windows : null;
}

export async function readGoQuota(deps: ReadGoQuotaDeps): Promise<QuotaReading> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${deps.apiKey}`,
  };
  if (deps.orgId) {
    headers["x-opencode-org-id"] = deps.orgId;
  }

  const fetched = await fetchQuotaJson({
    source: SOURCE,
    fetch: deps.fetch,
    url: deps.url ?? DEFAULT_USAGE_URL,
    headers,
    nowMs: deps.nowMs,
    timeoutMs: deps.timeoutMs,
    mapStatus: (status) => (status === 403 ? "no_plan" : null),
  });
  if (!fetched.ok) return fetched.reading;

  const windows = parseGoUsage(fetched.body);
  if (!windows) return quotaErrorReading(SOURCE, deps.nowMs(), "malformed");
  return {
    source: SOURCE,
    fetchedAtMs: deps.nowMs(),
    windows,
  };
}
