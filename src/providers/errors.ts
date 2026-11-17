/**
 * HTTP failure classification (#12d) and retry delays. Fatal errors fail the turn at once; transient
 * ones back off with full jitter, honoring Retry-After, within maxTransportRetries.
 */
import type { ProviderErrorKind } from "./types.ts";

export interface Classified {
  kind: ProviderErrorKind;
  transient: boolean;
  /** Another provider could plausibly succeed (fallback list, M1.2). Config errors never qualify. */
  fallbackEligible: boolean;
}

// A 429 that means "you're out of money" must not be retried: retrying can't fix it.
const SPEND_LIMIT = /enforced_spend_limit_reached|spend(?:ing)? limit|prepay|insufficient[_ ](?:balance|quota|funds)|quota[_ ]exceeded|billing|credit/i;
const UNSUPPORTED = /model[_ ]not[_ ]found|unknown model|does not exist|not supported|unsupported model/i;

export function classifyHttp(status: number, body: string): Classified {
  if (status === 401 || status === 403) return { kind: "auth", transient: false, fallbackEligible: false };
  if (status === 402) return { kind: "spend_limit", transient: false, fallbackEligible: false };
  if (status === 404) return { kind: "unsupported", transient: false, fallbackEligible: true };
  if (status === 408) return { kind: "timeout", transient: true, fallbackEligible: true };
  if (status === 429) {
    return SPEND_LIMIT.test(body)
      ? { kind: "spend_limit", transient: false, fallbackEligible: false }
      : { kind: "rate_limited", transient: true, fallbackEligible: true };
  }
  if (status >= 500) return { kind: "server", transient: true, fallbackEligible: true };
  if ((status === 400 || status === 422) && UNSUPPORTED.test(body)) return { kind: "unsupported", transient: false, fallbackEligible: true };
  return { kind: "bad_request", transient: false, fallbackEligible: false };
}

/** Retry-After as seconds or an HTTP date, in ms; undefined when absent or unreadable. */
export function retryAfterMs(header: string | null, nowMs: number): number | undefined {
  if (!header) return undefined;
  const secs = Number(header.trim());
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : undefined;
}

export interface BackoffOptions {
  baseMs: number;
  capMs: number;
  random: () => number;
}

/** Full jitter: uniform in [0, min(cap, base * 2^attempt)]; a server's Retry-After is a floor. */
export function backoffMs(attempt: number, opts: BackoffOptions, retryAfter?: number): number {
  const ceiling = Math.min(opts.capMs, opts.baseMs * 2 ** attempt);
  const jitter = Math.floor(opts.random() * ceiling);
  return retryAfter === undefined ? jitter : Math.max(jitter, Math.min(retryAfter, opts.capMs));
}
