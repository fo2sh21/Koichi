// Posts the compiled body unchanged (its hash proves what was sent).
import { anthropicMessageEvents, createAnthropicStreamParser } from "./anthropic-wire.ts";
import type { DialectProfile } from "./profiles.ts";
import { createHttpProvider, type ProviderTransportOptions } from "./transport.ts";
import type { Provider } from "./types.ts";

export type AnthropicOptions = ProviderTransportOptions;

const ANTHROPIC_VERSION = "2023-06-01";

function formatAnthropicError(status: number, text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: { type?: unknown; message?: unknown } };
    const err = parsed?.error;
    if (err && typeof err === "object") {
      const errType = typeof err.type === "string" && err.type !== "" ? err.type : undefined;
      const errMsg = typeof err.message === "string" && err.message !== "" ? err.message : undefined;
      if (errType && errMsg) return `HTTP ${status}: ${errType}: ${errMsg}`;
      if (errMsg) return `HTTP ${status}: ${errMsg}`;
      if (errType) return `HTTP ${status}: ${errType}`;
    }
  } catch {}
  return `HTTP ${status}: ${text.slice(0, 256)}`;
}

export function createAnthropicProvider(profile: DialectProfile, opts: AnthropicOptions): Provider {
  return createHttpProvider(profile, opts, {
    path: "/messages",
    wire: "anthropic",
    passBack: "omit-as-run",
    headers: (apiKey, reqHeaders) => {
      const h: Record<string, string> = {
        "content-type": "application/json",
        "anthropic-version": ANTHROPIC_VERSION,
        ...reqHeaders,
      };
      if (apiKey) h["x-api-key"] = apiKey;
      return h;
    },
    streamParser: createAnthropicStreamParser,
    messageEvents: anthropicMessageEvents,
    formatError: formatAnthropicError,
  });
}
