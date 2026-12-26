import type { McpCheckFn, McpCheckRequest, McpCheckVerdict } from "../../mcp/types.ts";
import { MAX_OUTPUT_TOKENS, type AskModel } from "../../skills/model-call.ts";
import { sendBudgetedCall } from "./budgeted-send.ts";
import { SKILL_CHECK_TIMEOUT_MS, skillCheckModels } from "./skill-checks.ts";
import type { RunContext } from "./run-context.ts";

export interface McpCheckRunnerInput {
  ask: AskModel;
  model?: string;
  request: McpCheckRequest;
  signal?: AbortSignal;
}

export type McpCheckRunner = (
  input: McpCheckRunnerInput,
) => Promise<ReadonlyMap<string, { verdict: McpCheckVerdict; why: string }>>;

function unansweredMap(req: McpCheckRequest, why: string): Map<string, { verdict: McpCheckVerdict; why: string }> {
  const out = new Map<string, { verdict: McpCheckVerdict; why: string }>();
  for (const t of req.tools) out.set(t.definition.name, { verdict: "unanswered", why });
  return out;
}

/**
 * Runs the MCP definition check through `sendBudgetedCall`, so checks share run budgets, abort handling, and event logging.
 */
export function makeMcpCheckFn(
  rc: RunContext,
  nodeId: string,
  runner?: McpCheckRunner,
): McpCheckFn | undefined {
  if (rc.opts.attended !== true || rc.opts.mode === "plan" || !rc.opts.provider || !runner) {
    return undefined;
  }
  if (rc.opts.smart !== true && rc.desugared.tier !== "auto") {
    return undefined;
  }
  const provider = rc.opts.provider;
  return async (req: McpCheckRequest, signal?: AbortSignal) => {
    const baseSignal = signal ?? rc.opts.signal ?? new AbortController().signal;
    if (baseSignal.aborted) return unansweredMap(req, "check cancelled");
    const ctrl = new AbortController();
    const onBaseAbort = () => ctrl.abort();
    baseSignal.addEventListener("abort", onBaseAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), SKILL_CHECK_TIMEOUT_MS);

    let budgetStopped = false;
    const models = skillCheckModels(rc.opts.skillChecks, rc.opts.reviewer, rc.opts.model);
    const ask: AskModel = async ({ system, user, maxOutputTokens, signal: innerSignal }) => {
      const res = await sendBudgetedCall(rc, provider, nodeId, [{ kind: "user_text", text: user }], baseSignal, {
        noTools: true,
        purpose: "skill_check",
        idPrefix: "mcpcheck",
        system,
        ...(models.primary !== undefined ? { model: models.primary } : {}),
        maxOutputTokens: Math.min(maxOutputTokens, MAX_OUTPUT_TOKENS),
        signal: innerSignal ? AbortSignal.any([ctrl.signal, innerSignal]) : ctrl.signal,
        fatalThrows: false,
      });
      if (res.stop) {
        budgetStopped = true;
        ctrl.abort();
      }
      if (res.transportError || res.error !== undefined) {
        throw new Error(res.error ?? "mcp tool check call failed");
      }
      return { text: res.text, model: res.model };
    };

    try {
      const result = await runner({
        ask,
        ...(models.primary !== undefined ? { model: models.primary } : {}),
        request: req,
        signal: ctrl.signal,
      });
      if (budgetStopped || baseSignal.aborted || ctrl.signal.aborted) {
        return unansweredMap(req, "check stopped");
      }
      return result;
    } catch {
      return unansweredMap(req, "check unavailable");
    } finally {
      clearTimeout(timer);
      baseSignal.removeEventListener("abort", onBaseAbort);
    }
  };
}
