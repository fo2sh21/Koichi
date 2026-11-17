import type { SqlDb } from "../src/core/sqlite.ts";
import type { DirectProposal } from "../src/executor/stub.ts";
import { runGraph, type GraphExecutorOptions, type GraphRunOutcome } from "../src/graph/executor.ts";
import { buildDirectGraph, buildReActGraph } from "../src/graph/nodes.ts";
import { scripted } from "./scripted-provider.ts";

export function runDirect(db: SqlDb, runId: string, proposal: DirectProposal, opts: GraphExecutorOptions): Promise<GraphRunOutcome> {
  return runGraph(db, runId, buildDirectGraph({ id: runId, tool: proposal.tool, args: proposal.args }), opts);
}

export function runReadTurns(db: SqlDb, runId: string, proposal: DirectProposal, opts: GraphExecutorOptions): Promise<GraphRunOutcome> {
  const manifest = buildReActGraph({
    id: runId,
    tier: "plan",
    maxIterations: 5,
    declaredEffectClass: "read",
    planEnvelope: { allowedTools: [proposal.tool], maxEffectClass: "read", allowOutsideRoot: false },
    verify: { verifierKind: "noop_read_only" },
  });
  return runGraph(db, runId, manifest, {
    approvePlan: true,
    provider: scripted(() => ({ proposals: [proposal], stopReason: "continue", tokensIn: 1, tokensOut: 1 })),
    ...opts,
  });
}
