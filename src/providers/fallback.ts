import type { Provider, StreamEvent } from "./types.ts";

export interface FallbackEntry {
  provider: Provider;
  model?: string;
}

const CONTENT: ReadonlySet<StreamEvent["type"]> = new Set(["text", "reasoning", "tool_call", "finish"]);

export function createFallbackProvider(entries: readonly FallbackEntry[]): Provider {
  const primary = entries[0];
  if (!primary) throw new Error("fallback chain is empty");
  if (primary.model !== undefined) throw new Error("the primary's model comes from the compiled request");
  const wire = primary.provider.capabilities.wire ?? "openai";
  const required = primary.provider.capabilities.passBack === "required";
  for (const e of entries.slice(1)) {
    if ((e.provider.capabilities.wire ?? "openai") !== wire) {
      throw new Error(`fallback ${e.provider.id} uses ${e.provider.capabilities.wire ?? "openai"} wire, expected ${wire} like ${primary.provider.id}`);
    }
    if ((e.provider.capabilities.passBack === "required") !== required) {
      throw new Error(`fallback ${e.provider.id} needs a different passBack body than ${primary.provider.id}`);
    }
  }
  return {
    id: primary.provider.id,
    capabilities: primary.provider.capabilities,
    async *send(req, signal) {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        const sent = entry.model === undefined ? req : { ...req, body: { ...req.body, model: entry.model } };
        let content = false;
        let failure: Extract<StreamEvent, { type: "error" }> | undefined;
        for await (const e of entry.provider.send(sent, signal)) {
          if (e.type === "error") {
            failure = e;
            break;
          }
          if (CONTENT.has(e.type)) content = true;
          yield e;
        }
        if (!failure) return;
        const next = entries[i + 1];
        if (!next || content || !failure.fallbackEligible || signal.aborted) {
          yield failure;
          return;
        }
        yield {
          type: "fallback",
          from: entry.provider.id,
          to: next.provider.id,
          ...(next.model !== undefined ? { model: next.model } : {}),
          kind: failure.kind,
          ...(failure.status !== undefined ? { status: failure.status } : {}),
        };
      }
    },
  };
}
