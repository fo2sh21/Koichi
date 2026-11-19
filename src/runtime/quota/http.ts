import type { QuotaErrorKind, QuotaReading } from "../../providers/quota-types.ts";

export const DEFAULT_TIMEOUT_MS = 10_000;

export interface QuotaHttpDeps {
  fetch: typeof fetch;
  apiKey: string;
  nowMs: () => number;
  url?: string;
  timeoutMs?: number;
}

export interface FetchQuotaJsonOptions {
  source: string;
  fetch: typeof fetch;
  url: string;
  method?: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  nowMs: () => number;
  timeoutMs?: number;
  mapStatus?: (status: number) => QuotaErrorKind | null;
  hintFor?: (kind: QuotaErrorKind, status?: number) => string | undefined;
}

export type FetchQuotaJsonResult =
  | { ok: true; body: unknown }
  | { ok: false; reading: QuotaReading };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function quotaErrorReading(
  source: string,
  fetchedAtMs: number,
  kind: QuotaErrorKind,
  status?: number,
  hint?: string,
): QuotaReading {
  return {
    source,
    fetchedAtMs,
    error: {
      kind,
      ...(status !== undefined ? { status } : {}),
      ...(hint !== undefined ? { hint } : {}),
    },
  };
}

export async function fetchQuotaJson(opts: FetchQuotaJsonOptions): Promise<FetchQuotaJsonResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const fail = (kind: QuotaErrorKind, status?: number): FetchQuotaJsonResult => ({
    ok: false,
    reading: quotaErrorReading(opts.source, opts.nowMs(), kind, status, opts.hintFor?.(kind, status)),
  });

  try {
    let res: Response;
    try {
      res = await opts.fetch(opts.url, {
        method: opts.method ?? "GET",
        headers: opts.headers,
        ...(opts.body !== undefined ? { body: opts.body } : {}),
        signal: controller.signal,
      });
    } catch {
      return fail(timedOut || controller.signal.aborted ? "timeout" : "network");
    }

    if (!res.ok) {
      const mapped = opts.mapStatus?.(res.status);
      if (mapped) return fail(mapped);
      if (res.status === 401) return fail("auth");
      return fail("http", res.status);
    }

    try {
      return { ok: true, body: await res.json() };
    } catch {
      return fail(timedOut || controller.signal.aborted ? "timeout" : "malformed");
    }
  } finally {
    clearTimeout(timer);
  }
}
