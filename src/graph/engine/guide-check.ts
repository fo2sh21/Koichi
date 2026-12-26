import { guideAsCheckSkill } from "../../guides/format.ts";
import { checkSkill, type AskModel } from "../../skills/check.ts";
import { SkillCheckStore } from "../../skills/check-store.ts";
import { MAX_OUTPUT_TOKENS } from "../../skills/model-call.ts";
import type { SkillCheck } from "../../skills/types.ts";
import { sendBudgetedCall } from "./budgeted-send.ts";
import { SKILL_CHECK_TIMEOUT_MS, skillCheckModels } from "./skill-checks.ts";
import type { RunContext } from "./run-context.ts";

export interface GuideCheckInput {
  readonly name: string;
  readonly description: string;
  readonly scrubbedText: string;
  readonly hash: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export async function checkGuideOutput(
  rc: RunContext,
  nodeId: string,
  input: GuideCheckInput,
): Promise<SkillCheck | null> {
  const store = rc.opts.skills?.checkStore ?? (rc.opts.stateDir ? new SkillCheckStore(rc.opts.stateDir) : null);
  const saved = store?.check(input.hash) ?? null;
  if (saved) return saved;
  if (rc.opts.attended !== true) return null;
  const provider = rc.opts.provider;
  if (!provider) return null;

  const baseSignal = input.signal ?? rc.opts.signal ?? new AbortController().signal;
  if (baseSignal.aborted) return null;
  const timeoutMs = input.timeoutMs ?? SKILL_CHECK_TIMEOUT_MS;
  const ctrl = new AbortController();
  const onBaseAbort = () => ctrl.abort();
  baseSignal.addEventListener("abort", onBaseAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  let sawTransportError = false;
  let budgetStopped = false;
  const models = skillCheckModels(rc.opts.skillChecks, rc.opts.reviewer, rc.opts.model);
  const makeAsk = (model: string | undefined): AskModel => {
    return async ({ system, user, maxOutputTokens, signal }) => {
      const res = await sendBudgetedCall(rc, provider, nodeId, [{ kind: "user_text", text: user }], baseSignal, {
        noTools: true,
        purpose: "skill_check",
        idPrefix: "guidecheck",
        system,
        ...(model !== undefined ? { model } : {}),
        maxOutputTokens: Math.min(maxOutputTokens, MAX_OUTPUT_TOKENS),
        signal: signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal,
        fatalThrows: false,
      });
      if (res.stop) {
        budgetStopped = true;
        ctrl.abort();
      }
      if (res.transportError || res.error !== undefined) {
        sawTransportError = true;
        throw new Error(res.error ?? "guide check call failed");
      }
      return { text: res.text, model: res.model };
    };
  };

  try {
    const pseudo = guideAsCheckSkill(input.name, input.description, input.scrubbedText, input.hash);
    const result = await checkSkill(pseudo, makeAsk(models.primary), makeAsk(models.second), {
      signal: ctrl.signal,
      timeoutMs,
    });
    if (budgetStopped || baseSignal.aborted || ctrl.signal.aborted) {
      return null;
    }
    if (result.outcome === "unchecked" && sawTransportError) {
      return result;
    }
    store?.saveCheck(result);
    return result;
  } finally {
    clearTimeout(timer);
    baseSignal.removeEventListener("abort", onBaseAbort);
  }
}
