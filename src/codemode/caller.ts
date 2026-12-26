import { CODE_MODE_CAPS, scriptToolNames } from "./profile.ts";
import { appendEvent, scrubSecrets } from "../core/event-log.ts";
import type { PermissionVerdictInfo } from "../gateway/permissions/apply.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL } from "../mcp/types.ts";
import type { ScriptHost } from "../tools/contracts.ts";
import { getTool, wireSchema } from "../tools/registry.ts";
import { formatProposalArgsForLog } from "../tools/write_file.ts";
import { checkProposal } from "../graph/engine/batch-plan.ts";
import { dispatchScriptCall } from "../graph/engine/dispatch-seam.ts";
import { withLogWriteRetry } from "../graph/engine/log-retry.ts";
import { rcRegistry, type RunContext } from "../graph/engine/run-context.ts";
import type { GraphRunOutcome } from "../graph/engine/types.ts";

export interface ScriptCaller extends ScriptHost {
  stopped(): GraphRunOutcome | undefined;
  close(): void;
  drain(): Promise<void>;
}

function logRefusal(rc: RunContext, nodeId: string, callId: string, tool: string, args: unknown, reason: string, permission?: PermissionVerdictInfo): Error {
  const caller = { kind: "script" as const, callId };
  withLogWriteRetry("tool.denied.script", () => {
    const proposed = appendEvent(rc.db, rc.runId, "tool.proposed", { nodeId, tool, args: formatProposalArgsForLog(tool, args).logArgs, caller }, { actor: "model" });
    appendEvent(rc.db, rc.runId, "tool.denied", { nodeId, tool, reason, ...(permission ? { permission } : {}), caller }, { parentId: proposed.id, actor: "kernel" });
  });
  return new Error(reason);
}

export function makeScriptCaller(rc: RunContext, nodeId: string, callId: string): ScriptCaller {
  const registry = rcRegistry(rc);
  const tools = scriptToolNames(registry, rc.currentEnvelope.allowedTools);
  let early: GraphRunOutcome | undefined;
  let closed = false;
  let queue: Promise<unknown> = Promise.resolve();
  let calls = 0;

  const one = async (tool: string, args: unknown): Promise<unknown> => {
    if (early) throw new Error("the run was paused; the script was stopped");
    if (closed) throw new Error("run_script has finished; no more tool calls");
    const frozen = structuredClone(args ?? {});
    if (++calls > CODE_MODE_CAPS.maxCalls) throw logRefusal(rc, nodeId, callId, tool, frozen, `run_script: more than ${CODE_MODE_CAPS.maxCalls} tool calls`);
    const def = getTool(registry, tool);
    if (tool === MCP_SEARCH_TOOL || tool === MCP_CALL_TOOL || def?.mcp !== undefined || !tools.includes(tool)) {
      throw logRefusal(rc, nodeId, callId, tool, frozen, `${tool} is not available in run_script (read-only tools only: ${tools.join(", ")})`);
    }
    const verdict = checkProposal(rc, tool, frozen);
    if (verdict.verdict === "ask") throw logRefusal(rc, nodeId, callId, tool, frozen, `${tool} needs approval here; call it directly instead of from run_script`, verdict.permission);
    if (verdict.verdict === "allow" && (verdict.effectiveEffectClass ?? "read") !== "read") {
      throw logRefusal(rc, nodeId, callId, tool, frozen, `${tool} with these arguments is not read-only; call it directly`, verdict.permission);
    }
    const failures = rc.consecutiveFailures;
    const history = rc.callHistory.length;
    rc.consecutiveFailures = 0;
    try {
      const disp = await dispatchScriptCall(rc, nodeId, tool, frozen, callId);
      if (disp.earlyReturn) {
        early = disp.earlyReturn;
        throw new Error("the run was paused; the script was stopped");
      }
      if (!disp.result.ok) {
        const error = scrubSecrets(disp.result.error ?? `${tool} failed`, new WeakSet<object>()) as string;
        throw new Error(error);
      }
      const seen = scrubSecrets(disp.result.output ?? null, new WeakSet<object>()) as unknown;
      return typeof seen === "string" ? seen : JSON.parse(JSON.stringify(seen ?? null));
    } finally {
      if (!early) {
        rc.consecutiveFailures = failures;
        rc.callHistory.splice(history);
      }
    }
  };

  return {
    tools,
    call(tool, args) {
      const next = queue.then(() => one(tool, args));
      queue = next.catch(() => undefined);
      return next;
    },
    help(tool) {
      const def = getTool(registry, tool);
      if (!def || def.mcp !== undefined || tool === MCP_SEARCH_TOOL || tool === MCP_CALL_TOOL || !tools.includes(tool)) {
        return `${tool} is not available in run_script. Tools: ${tools.join(", ")}`;
      }
      return `${tool}: ${def.description}\narguments (JSON schema): ${JSON.stringify(wireSchema(def))}\nreturns: the tool's result as a plain object (or a string for text results)`;
    },
    stopped: () => early,
    close: () => {
      closed = true;
    },
    drain: async () => {
      await queue;
    },
  };
}
