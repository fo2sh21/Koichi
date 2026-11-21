import type { ToolDispatchResult } from "../runtime.ts";
import { dispatchSingleTool } from "./dispatch.ts";
import type { RunContext } from "./run-context.ts";
import type { GraphRunOutcome } from "./types.ts";

export async function dispatchScriptCall(
  rc: RunContext,
  nodeId: string,
  tool: string,
  args: unknown,
  callId: string,
): Promise<{ result: ToolDispatchResult; earlyReturn?: GraphRunOutcome }> {
  if (typeof callId !== "string" || callId.length === 0) throw new Error("dispatchScriptCall requires a non-empty callId");
  rc.currentCaller = { kind: "script", callId };
  try {
    return await dispatchSingleTool(rc, nodeId, tool, args);
  } finally {
    rc.currentCaller = undefined;
  }
}
