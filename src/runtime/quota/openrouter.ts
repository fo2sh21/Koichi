import type { QuotaBalance, QuotaErrorKind, QuotaReading, QuotaWindow } from "../../providers/quota-types.ts";
import { fetchQuotaJson, isRecord, quotaErrorReading, type QuotaHttpDeps } from "./http.ts";

const DEFAULT_KEY_URL = "https://openrouter.ai/api/v1/key";
const DEFAULT_CREDITS_URL = "https://openrouter.ai/api/v1/credits";
const SOURCE = "openrouter";

export type ReadOpenRouterQuotaDeps = QuotaHttpDeps;

export type OpenRouterKeyParseResult =
  | { ok: true; window: QuotaWindow | null }
  | { ok: false };

export function parseOpenRouterKey(body: unknown): OpenRouterKeyParseResult {
  if (!isRecord(body) || !isRecord(body.data)) return { ok: false };
  const data = body.data;
  if (data.limit === null) {
    return { ok: true, window: null };
  }
  if (typeof data.limit !== "number" || !Number.isFinite(data.limit) || data.limit < 0) {
    return { ok: false };
  }
  if (data.limit === 0) {
    return { ok: true, window: null };
  }

  let rawPercent: number;
  if (typeof data.limit_remaining === "number" && Number.isFinite(data.limit_remaining)) {
    rawPercent = ((data.limit - data.limit_remaining) / data.limit) * 100;
  } else if (
    (data.limit_remaining === null || data.limit_remaining === undefined) &&
    typeof data.usage === "number" &&
    Number.isFinite(data.usage)
  ) {
    rawPercent = (data.usage / data.limit) * 100;
  } else {
    return { ok: false };
  }

  const percent = Math.min(100, Math.max(0, rawPercent));
  return {
    ok: true,
    window: {
      id: "key-limit",
      percent,
      resetsAt: null,
      limited: percent >= 100,
      confidence: "reported",
    },
  };
}

export function parseOpenRouterCredits(body: unknown): QuotaBalance | null {
  if (!isRecord(body) || !isRecord(body.data)) return null;
  const { total_credits, total_usage } = body.data;
  if (typeof total_credits !== "number" || !Number.isFinite(total_credits)) return null;
  if (typeof total_usage !== "number" || !Number.isFinite(total_usage)) return null;
  const amount = total_credits - total_usage;
  return {
    currency: "USD",
    amount,
    available: amount > 0,
  };
}

type EndpointParseResult<T> = { ok: true; value: T } | { ok: false };

type EndpointOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; error: { kind: QuotaErrorKind; status?: number }; fetchedAtMs: number };

function toEndpointOutcome<T>(
  fetched: Awaited<ReturnType<typeof fetchQuotaJson>>,
  parse: (body: unknown) => EndpointParseResult<T>,
  nowMs: () => number,
): EndpointOutcome<T> {
  if (!fetched.ok) {
    if ("error" in fetched.reading) {
      return { ok: false, error: fetched.reading.error, fetchedAtMs: fetched.reading.fetchedAtMs };
    }
    return { ok: false, error: { kind: "malformed" }, fetchedAtMs: nowMs() };
  }
  const parsed = parse(fetched.body);
  if (!parsed.ok) {
    return { ok: false, error: { kind: "malformed" }, fetchedAtMs: nowMs() };
  }
  return { ok: true, value: parsed.value };
}

export async function readOpenRouterQuota(deps: ReadOpenRouterQuotaDeps): Promise<QuotaReading> {
  const headers = {
    Authorization: `Bearer ${deps.apiKey}`,
    Accept: "application/json",
  };
  const [keyFetched, creditsFetched] = await Promise.all([
    fetchQuotaJson({
      source: SOURCE,
      fetch: deps.fetch,
      url: DEFAULT_KEY_URL,
      headers,
      nowMs: deps.nowMs,
      timeoutMs: deps.timeoutMs,
    }),
    fetchQuotaJson({
      source: SOURCE,
      fetch: deps.fetch,
      url: DEFAULT_CREDITS_URL,
      headers,
      nowMs: deps.nowMs,
      timeoutMs: deps.timeoutMs,
    }),
  ]);

  const keyOutcome = toEndpointOutcome<QuotaWindow | null>(
    keyFetched,
    (body) => {
      const parsed = parseOpenRouterKey(body);
      return parsed.ok ? { ok: true, value: parsed.window } : { ok: false };
    },
    deps.nowMs,
  );
  const creditsOutcome = toEndpointOutcome<QuotaBalance>(
    creditsFetched,
    (body) => {
      const balance = parseOpenRouterCredits(body);
      return balance ? { ok: true, value: balance } : { ok: false };
    },
    deps.nowMs,
  );

  if (!keyOutcome.ok && !creditsOutcome.ok) {
    return quotaErrorReading(SOURCE, keyOutcome.fetchedAtMs, keyOutcome.error.kind, keyOutcome.error.status);
  }

  const windows = keyOutcome.ok && keyOutcome.value ? [keyOutcome.value] : [];
  const balances = creditsOutcome.ok ? [creditsOutcome.value] : undefined;

  if (windows.length === 0 && !balances && !creditsOutcome.ok && creditsOutcome.error.kind === "malformed") {
    return quotaErrorReading(SOURCE, deps.nowMs(), "malformed");
  }

  const reading: QuotaReading = {
    source: SOURCE,
    fetchedAtMs: deps.nowMs(),
    windows,
  };
  if (balances) {
    reading.balances = balances;
  }
  return reading;
}
