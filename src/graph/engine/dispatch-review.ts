import type { Verdict } from "../../gateway/chain-types.ts";
import { gatherEvidence, reviewAttempts, reviewerMayAnswer, runReviewer } from "../../gateway/review/index.ts";
import type { ToolDef } from "../../tools/contracts.ts";
import { pinnedSession } from "./provider-turn.ts";
import type { RunContext } from "./run-context.ts";

export async function reviewCall(
  rc: RunContext,
  verdict: Verdict,
  call: { nodeId: string; tool: string; args: unknown; calledDef: ToolDef | undefined; toolCallId: string | undefined; proposalEventId: number | undefined; unattended: boolean },
): Promise<Verdict> {
  const { opts } = rc;
  if (!reviewerMayAnswer(verdict) || !opts.provider || !opts.model) return verdict;
  // A refusal is only useful to something that reads it and can try another way.
  const agentHears = call.toolCallId !== undefined || rc.currentCaller?.kind === "script";
  const mark = call.calledDef?.mcp;
  const mcpInfo = opts.mcp?.toolState(call.tool);
  const mcp = mark
    ? {
        server: mark.server,
        tool: call.tool,
        defHash: mcpInfo?.state.defHash ?? mark.defHash,
        definition: mcpInfo?.state.definition ?? {
          name: mark.tool,
          description: call.calledDef!.description,
          inputSchema: call.calledDef!.inputSchema.rawJsonSchema ?? {},
        },
      }
    : mcpInfo
      ? { server: mcpInfo.server, tool: call.tool, defHash: mcpInfo.state.defHash, definition: mcpInfo.state.definition }
      : undefined;
  return runReviewer({
    db: rc.db,
    runId: rc.runId,
    sessionId: opts.sessionId ?? rc.runId,
    provider: opts.provider,
    model: opts.model,
    ...(opts.reviewer ? { reviewer: opts.reviewer } : {}),
    attempts: reviewAttempts(opts.reviewer, opts.model),
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(mark !== undefined ? { mcpCall: true } : {}),
    verdict,
    tool: call.tool,
    args: call.args,
    todo: rc.todo,
    nodeId: call.nodeId,
    ...(opts.projectRoot
      ? {
          evidence: gatherEvidence({
            tool: call.tool,
            args: call.args,
            abs: verdict.abs,
            scope: {
              projectRoot: opts.projectRoot,
              allowedRoots: opts.outsideRootPolicy?.allowedRoots ?? [],
              ...(opts.stateDir ? { stateDir: opts.stateDir } : {}),
            },
            ...(mcp ? { mcp } : {}),
          }),
        }
      : {}),
    graphId: rc.persisted.manifest.id,
    proposalEventId: call.proposalEventId,
    ...(opts.projectRoot ? { projectRoot: opts.projectRoot } : {}),
    refusal: !agentHears ? "hold" : call.unattended ? "keep" : "hold-repeats",
    ...reviewHeaders(rc),
  });
}

function reviewHeaders(rc: RunContext): { headers?: Record<string, string> } {
  const header = rc.opts.profile?.sessionHeader;
  const sessionId = header ? pinnedSession(rc) : undefined;
  return header && sessionId ? { headers: { [header]: sessionId } } : {};
}
