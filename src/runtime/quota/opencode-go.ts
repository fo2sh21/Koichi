import type { QuotaErrorKind, QuotaReading, QuotaWindow } from "../../providers/quota-types.ts";

const DEFAULT_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
const DEFAULT_TIMEOUT_MS = 10_000;
const WINDOW_ORDER = ["rolling", "weekly", "monthly"] as const;

export interface ReadGoQuotaDeps {
  fetch: typeof fetch;
  apiKey: string;
  orgId?: string;
  nowMs: () => number;
  url?: string;
  timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
  const url = deps.url ?? DEFAULT_USAGE_URL;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${deps.apiKey}`,
  };
  if (deps.orgId) {
    headers["x-opencode-org-id"] = deps.orgId;
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const fail = (kind: QuotaErrorKind, status?: number): QuotaReading => ({
    source: "opencode-go",
    fetchedAtMs: deps.nowMs(),
    error: status === undefined ? { kind } : { kind, status },
  });

  try {
    let res: Response;
    try {
      res = await deps.fetch(url, {
        method: "GET",
        headers,
        signal: controller.signal,
      });
    } catch {
      return fail(timedOut || controller.signal.aborted ? "timeout" : "network");
    }

    if (res.status === 403) return fail("no_plan");
    if (res.status === 401) return fail("auth");
    if (!res.ok) return fail("http", res.status);

    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return fail(timedOut || controller.signal.aborted ? "timeout" : "malformed");
    }

    const windows = parseGoUsage(body);
    if (!windows) return fail("malformed");
    return {
      source: "opencode-go",
      fetchedAtMs: deps.nowMs(),
      windows,
    };
  } finally {
    clearTimeout(timer);
  }
}
