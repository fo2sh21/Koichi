import type { PricingConfig } from "../config/pricing-config.ts";
import { backoffMs, classifyHttp, retryAfterMs } from "./errors.ts";
import { priceTurnWithSource, type PriceCatalogSource } from "./pricing.ts";
import type { DialectProfile } from "./profiles.ts";
import { StallError, withinIdle } from "./idle.ts";
import { sseData } from "./sse.ts";
import type { CompiledRequest, HealCause, PassBackRule, Provider, StreamEvent, WireProtocol } from "./types.ts";

export interface ProviderTransportOptions {
  apiKey?: string;
  env?: Record<string, string | undefined>;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  maxTransportRetries?: number;
  idleTimeoutMs?: number;
  retryBaseDelayMs?: number;
  retryCapMs?: number;
  random: () => number;
  nowMs: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  pricing?: PricingConfig;
  catalog?: PriceCatalogSource;
}

export interface HttpTransport {
  path: string;
  wire: WireProtocol;
  passBack?: PassBackRule;
  headers: (apiKey: string, reqHeaders?: Record<string, string>) => Record<string, string>;
  streamParser: () => (chunk: unknown) => StreamEvent[];
  messageEvents: (obj: unknown) => StreamEvent[];
  formatError?: (status: number, body: string) => string;
  prepareBody?: (body: Record<string, unknown>) => Record<string, unknown>;
  onBadRequest?: (text: string, reqBody: Record<string, unknown>) => { cause: HealCause; body: Record<string, unknown> } | undefined;
}

type ErrorEvent = Extract<StreamEvent, { type: "error" }>;

function malformed(message: string): ErrorEvent {
  return { type: "error", kind: "malformed_response", message, fallbackEligible: false, attempts: 1 };
}

function aborted(attempts: number): ErrorEvent {
  return { type: "error", kind: "aborted", message: "request aborted", fallbackEligible: false, attempts };
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

async function* bodyChunks(body: ReadableStream<Uint8Array>, idleMs: number): AsyncIterable<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await withinIdle(reader.read(), idleMs, () => void reader.cancel().catch(() => {}));
      if (done) return;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

export function createHttpProvider(profile: DialectProfile, opts: ProviderTransportOptions, transport: HttpTransport): Provider {
  const env = opts.env ?? process.env;
  const apiKey = opts.apiKey ?? (profile.apiKeyEnv ? env[profile.apiKeyEnv] : undefined) ?? "";
  const url = `${(opts.baseUrl ?? profile.baseUrl).replace(/\/+$/, "")}${transport.path}`;
  const fetchFn = opts.fetchImpl ?? fetch;
  const maxRetries = Math.max(0, Math.floor(opts.maxTransportRetries ?? 2));
  const backoff = { baseMs: Math.max(0, opts.retryBaseDelayMs ?? 500), capMs: opts.retryCapMs ?? 30_000, random: opts.random };
  const sleep = opts.sleep ?? defaultSleep;
  const idleMs = profile.streaming ? Math.max(0, opts.idleTimeoutMs ?? 45_000) : 0;

  return {
    id: profile.id,
    capabilities: {
      streaming: profile.streaming,
      streamingToolCalls: profile.streamingToolCalls,
      passBack: transport.passBack ?? profile.passBack,
      ...(transport.wire === "openai" ? {} : { wire: transport.wire }),
    },
    async *send(req: CompiledRequest, signal: AbortSignal): AsyncIterable<StreamEvent> {
      if (profile.keyRequired && !apiKey) {
        yield { type: "error", kind: "missing_key", message: `${profile.apiKeyEnv ?? "an API key"} is not set`, fallbackEligible: false, attempts: 0 };
        return;
      }
      const headers = transport.headers(apiKey, req.headers);
      let body = JSON.stringify(transport.prepareBody ? transport.prepareBody(req.body) : req.body);
      const model = typeof req.body.model === "string" ? req.body.model : undefined;
      const withPrice = (ev: StreamEvent): StreamEvent => {
        if (ev.type !== "usage") return ev;
        if (
          opts.catalog === undefined &&
          opts.pricing === undefined &&
          ev.usage.listCostUsd === undefined &&
          !(profile.reportsPrice === true && ev.usage.providerCostUsd !== undefined)
        ) {
          return ev;
        }
        const priced = priceTurnWithSource(ev.usage, {
          profile,
          model,
          ...(opts.pricing !== undefined ? { pricing: opts.pricing } : {}),
          ...(opts.catalog !== undefined ? { catalog: opts.catalog } : {}),
          nowMs: opts.nowMs(),
        });
        return {
          type: "usage",
          usage: {
            ...ev.usage,
            priceUsd: priced.usd,
            ...(priced.source !== undefined ? { priceSource: priced.source } : {}),
          },
        };
      };

      for (let attempt = 0; ; attempt++) {
        const attempts = attempt + 1;
        if (signal.aborted) {
          yield aborted(attempt);
          return;
        }
        let yielded = false;
        const stallError = (e: StallError): ErrorEvent => ({ type: "error", kind: "network", message: e.message, fallbackEligible: !yielded, attempts });
        let res: Response;
        try {
          const pending = fetchFn(url, { method: "POST", headers, body, signal });
          res = await withinIdle(pending, idleMs, () => void pending.then((r) => r.body?.cancel()).catch(() => {}));
        } catch (e) {
          if (signal.aborted) {
            yield aborted(attempts);
            return;
          }
          if (e instanceof StallError) {
            if (attempt < maxRetries) {
              yield { type: "degraded", cause: "stalled" };
              continue;
            }
            yield stallError(e);
            return;
          }
          if (attempt < maxRetries) {
            await sleep(backoffMs(attempt, backoff), signal);
            continue;
          }
          yield { type: "error", kind: "network", message: e instanceof Error ? e.message : String(e), fallbackEligible: true, attempts };
          return;
        }

        if (!res.ok) {
          const text = await res.text().catch(() => "");
          if (signal.aborted) {
            yield aborted(attempts);
            return;
          }
          const c = classifyHttp(res.status, text);
          if (res.status === 400 && transport.onBadRequest) {
            const healed = transport.onBadRequest(text, req.body);
            if (healed) {
              body = JSON.stringify(healed.body);
              yield { type: "degraded", cause: healed.cause };
              // A heal is not a transport retry: it must not use up maxTransportRetries or add backoff.
              attempt--;
              continue;
            }
          }
          const wait = retryAfterMs(res.headers.get("retry-after"), opts.nowMs());
          const tooLong = wait !== undefined && wait > backoff.capMs;
          if (c.transient && !tooLong && attempt < maxRetries) {
            await sleep(backoffMs(attempt, backoff, wait), signal);
            continue;
          }
          const message = transport.formatError ? transport.formatError(res.status, text) : `HTTP ${res.status}: ${text.slice(0, 256)}`;
          yield { type: "error", kind: c.kind, status: res.status, message, fallbackEligible: c.fallbackEligible, attempts, ...(tooLong ? { retryAfterMs: wait } : {}) };
          return;
        }

        // A stream already partly consumed is never retried: its deltas would arrive twice.
        try {
          if ((res.headers.get("content-type") ?? "").includes("text/event-stream") && res.body) {
            const parseChunk = transport.streamParser();
            for await (const data of sseData(bodyChunks(res.body, idleMs))) {
              if (signal.aborted) {
                yield aborted(attempts);
                return;
              }
              if (data.trim() === "[DONE]") break;
              let chunk: unknown;
              try {
                chunk = JSON.parse(data);
              } catch {
                yield malformed(`invalid stream chunk: ${data.slice(0, 120)}`);
                return;
              }
              const events = parseChunk(chunk);
              for (const ev of events) {
                yielded = true;
                yield withPrice(ev);
                if (signal.aborted) {
                  yield aborted(attempts);
                  return;
                }
              }
              if (events.some((ev) => ev.type === "error")) return;
            }
            if (signal.aborted) {
              yield aborted(attempts);
              return;
            }
          } else {
            const text = await res.text();
            if (signal.aborted) {
              yield aborted(attempts);
              return;
            }
            let parsed: unknown;
            try {
              parsed = JSON.parse(text);
            } catch (e) {
              yield malformed(`invalid_json_response: ${e instanceof Error ? e.message : String(e)}`);
              return;
            }
            for (const ev of transport.messageEvents(parsed)) {
              yield withPrice(ev);
              if (signal.aborted) {
                yield aborted(attempts);
                return;
              }
            }
          }
        } catch (e) {
          if (signal.aborted) {
            yield aborted(attempts);
            return;
          }
          if (e instanceof StallError) {
            if (!yielded && attempt < maxRetries) {
              yield { type: "degraded", cause: "stalled" };
              continue;
            }
            yield stallError(e);
            return;
          }
          yield { type: "error", kind: "network", message: e instanceof Error ? e.message : String(e), fallbackEligible: false, attempts };
        }
        return;
      }
    },
  };
}
