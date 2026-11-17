/**
 * Scripted provider for tests and the bench (D2, D10): no network, no clock. Each send() replays the
 * next scripted turn; a function script can look at the request it was given.
 */
import type { CompiledRequest, Provider, ProviderCapabilities, StreamEvent } from "./types.ts";

export type StubTurn = readonly StreamEvent[];
export type StubScript = readonly StubTurn[] | ((req: CompiledRequest, turn: number) => StubTurn);

export interface StubProvider extends Provider {
  /** Every request received, in order, so tests can compare bytes. */
  readonly requests: CompiledRequest[];
}

export function createStubProvider(script: StubScript, capabilities?: Partial<ProviderCapabilities>): StubProvider {
  const requests: CompiledRequest[] = [];
  return {
    id: "stub",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none", ...capabilities },
    requests,
    async *send(req: CompiledRequest, signal: AbortSignal): AsyncIterable<StreamEvent> {
      const turn = requests.length;
      requests.push(req);
      const events = typeof script === "function" ? script(req, turn) : script[turn];
      if (!events) throw new Error(`stub provider has no scripted turn ${turn}`);
      for (const e of events) {
        if (signal.aborted) {
          yield { type: "error", kind: "aborted", message: "aborted", fallbackEligible: false, attempts: 1 };
          return;
        }
        yield e;
      }
    },
  };
}

/** Shorthand for a scripted turn: a final answer, tool calls, or both, with a matching finish. */
export function stubTurn(opts: {
  text?: string;
  reasoning?: { field?: "reasoning_content" | "reasoning"; text: string };
  calls?: { id?: string; name: string; args: unknown }[];
  finish?: "stop" | "tool_calls" | "length";
  usage?: { inputTokens: number; outputTokens: number };
}): StubTurn {
  const out: StreamEvent[] = [];
  if (opts.reasoning) out.push({ type: "reasoning", field: opts.reasoning.field ?? "reasoning_content", delta: opts.reasoning.text });
  if (opts.text !== undefined) out.push({ type: "text", delta: opts.text });
  (opts.calls ?? []).forEach((c, index) => out.push({ type: "tool_call", index, id: c.id, name: c.name, args: c.args }));
  if (opts.usage) out.push({ type: "usage", usage: opts.usage });
  out.push({ type: "finish", reason: opts.finish ?? (opts.calls?.length ? "tool_calls" : "stop") });
  return out;
}
