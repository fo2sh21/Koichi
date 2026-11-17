import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { stubTurn, type StubProvider, type StubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";

/** A scripted model turn in the shape the tests were written against; converted to stub stream events. */
export interface ScriptedTurn {
  proposals?: { tool: string; args: unknown }[];
  finalAnswer?: string;
  stopReason?: "completed" | "continue";
  tokensIn?: number;
  tokensOut?: number;
  estimatedCostUsd?: number;
  emitSubgraph?: GraphManifestSpec;
}

export type ScriptFn = (turn: number, req: CompiledRequest) => ScriptedTurn | Promise<ScriptedTurn>;

const KNOWN = new Set(["proposals", "finalAnswer", "stopReason", "tokensIn", "tokensOut", "estimatedCostUsd", "emitSubgraph"]);

// Throws instead of guessing: a shape the stub can't express must be ported by hand, not silently changed.
export function toStubTurn(t: ScriptedTurn): StubTurn {
  const extra = Object.keys(t).filter((k) => !KNOWN.has(k));
  if (extra.length > 0) throw new Error(`scripted turn has fields the stub cannot express: ${extra.join(", ")}`);
  const calls = t.proposals ?? [];
  const stopReason = t.stopReason ?? "continue";
  if (t.finalAnswer !== undefined && stopReason !== "completed") throw new Error("finalAnswer is only kept on a completed turn");
  if (t.estimatedCostUsd !== undefined && t.tokensIn === undefined) throw new Error("a scripted cost needs token counts");
  if ((t.tokensIn === undefined) !== (t.tokensOut === undefined)) throw new Error("set both tokensIn and tokensOut, or neither");
  const derived = calls.length > 0 ? "continue" : "completed";
  const control = {
    ...(stopReason !== derived ? { stopReason } : {}),
    ...(t.emitSubgraph ? { emitSubgraph: t.emitSubgraph } : {}),
  };
  return stubTurn({
    ...(t.finalAnswer !== undefined ? { text: t.finalAnswer } : {}),
    calls: calls.map((c) => ({ name: c.tool, args: c.args })),
    ...(t.tokensIn !== undefined
      ? { usage: { inputTokens: t.tokensIn, outputTokens: t.tokensOut!, ...(t.estimatedCostUsd !== undefined ? { providerCostUsd: t.estimatedCostUsd } : {}) } }
      : {}),
    ...(Object.keys(control).length > 0 ? { control } : {}),
  });
}

export function scripted(script: ScriptFn | readonly ScriptedTurn[]): StubProvider {
  const requests: CompiledRequest[] = [];
  return {
    id: "stub",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    requests,
    async *send(req: CompiledRequest, signal: AbortSignal) {
      const turn = requests.length;
      requests.push(req);
      const t = typeof script === "function" ? await script(turn, req) : script[turn];
      if (!t) throw new Error(`scripted provider has no turn ${turn}`);
      for (const e of toStubTurn(t)) {
        if (signal.aborted) {
          yield { type: "error", kind: "aborted", message: "aborted", fallbackEligible: false, attempts: 1 } as const;
          return;
        }
        yield e;
      }
    },
  };
}
