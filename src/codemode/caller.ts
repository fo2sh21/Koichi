import { scriptToolNames } from "./profile.ts";
import { scrubSecrets } from "../core/event-log.ts";
import type { ScriptHost } from "../tools/contracts.ts";
import { wireSchema } from "../tools/registry.ts";
import { checkProposal } from "../graph/engine/batch-plan.ts";
import { dispatchScriptCall } from "../graph/engine/dispatch-seam.ts";
import { rcRegistry, type RunContext } from "../graph/engine/run-context.ts";
import type { GraphRunOutcome } from "../graph/engine/types.ts";

export interface ScriptCaller extends ScriptHost {
  stopped(): GraphRunOutcome | undefined;
  close(): void;
}

export function makeScriptCaller(rc: RunContext, nodeId: string, callId: string): ScriptCaller {
  const registry = rcRegistry(rc);
  const tools = scriptToolNames(registry, rc.currentEnvelope.allowedTools);
  let early: GraphRunOutcome | undefined;
  let closed = false;
  let queue: Promise<unknown> = Promise.resolve();

  const one = async (tool: string, args: unknown): Promise<unknown> => {
    if (early) throw new Error("the run was paused; the script was stopped");
    if (closed) throw new Error("run_script has finished; no more tool calls");
    if (!tools.includes(tool)) throw new Error(`${tool} is not available in run_script (read-only tools only: ${tools.join(", ")})`);
    const frozen = structuredClone(args ?? {});
    const verdict = checkProposal(rc, tool, frozen);
    if (verdict.verdict === "ask") throw new Error(`${tool} needs approval here; call it directly instead of from run_script`);
    if (verdict.verdict !== "allow") throw new Error(`denied: ${verdict.reason ?? tool}`);
    if ((verdict.effectiveEffectClass ?? "read") !== "read") throw new Error(`${tool} with these arguments is not read-only; call it directly`);
    const failures = rc.consecutiveFailures;
    const history = rc.callHistory.length;
    rc.consecutiveFailures = 0;
    try {
      const disp = await dispatchScriptCall(rc, nodeId, tool, frozen, callId);
      if (disp.earlyReturn) {
        early = disp.earlyReturn;
        throw new Error("the run was paused; the script was stopped");
      }
      if (!disp.result.ok) throw new Error(disp.result.error ?? `${tool} failed`);
      const seen = scrubSecrets(disp.result.output ?? null, new WeakSet<object>()) as unknown;
      return typeof seen === "string" ? seen : JSON.stringify(seen ?? null);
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
      const def = registry.tools.get(tool);
      if (!def || !tools.includes(tool)) return `${tool} is not available in run_script. Tools: ${tools.join(", ")}`;
      return `${tool}: ${def.description}\narguments (JSON schema): ${JSON.stringify(wireSchema(def))}`;
    },
    stopped: () => early,
    close: () => {
      closed = true;
    },
  };
}
