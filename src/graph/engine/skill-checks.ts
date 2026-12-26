import type { SkillsConfig } from "../../config/operator.ts";
import type { ReviewerConfig } from "../../gateway/review/index.ts";
import type { Provider } from "../../providers/types.ts";
import { checkSkill, type AskModel } from "../../skills/check.ts";
import { MAX_OUTPUT_TOKENS } from "../../skills/model-call.ts";
import { comparePair } from "../../skills/pairs.ts";
import { sendBudgetedCall } from "./budgeted-send.ts";
import type { RunContext } from "./run-context.ts";

export function skillCheckModels(
  skills: SkillsConfig | undefined,
  reviewer: ReviewerConfig | undefined,
  sessionModel: string | undefined,
): { primary?: string; second?: string } {
  const primary = skills?.checkModel ?? sessionModel;
  const second =
    skills?.checkFallbackModel ??
    reviewer?.fallbackModel ??
    (skills?.checkModel && sessionModel && sessionModel !== skills.checkModel ? sessionModel : primary);
  return {
    ...(primary !== undefined ? { primary } : {}),
    ...(second !== undefined ? { second } : {}),
  };
}

export const SKILL_CHECK_CONCURRENCY = 6;
export const SKILL_CHECK_TIMEOUT_MS = 20_000;
export const SKILL_PAIR_LIMIT = 20;

const checkedForRun = new WeakSet<RunContext>();

async function runPool<T>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const count = Math.min(limit, items.length);
  const runners = Array.from({ length: count }, async () => {
    while (!signal.aborted) {
      const idx = next++;
      if (idx >= items.length) return;
      await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
}

export interface SkillCheckRunOptions {
  timeoutMs?: number;
  concurrency?: number;
  pairLimit?: number;
  fallbackProvider?: Provider;
}

export async function runSkillChecks(
  rc: RunContext,
  provider: Provider,
  nodeId: string,
  baseSignal: AbortSignal,
  opts: SkillCheckRunOptions = {},
): Promise<{ checked: number; pairs: number; aborted: boolean }> {
  const skills = rc.opts.skills;
  if (!skills || rc.opts.attended !== true) {
    return { checked: 0, pairs: 0, aborted: false };
  }
  if (checkedForRun.has(rc)) {
    return { checked: 0, pairs: 0, aborted: false };
  }
  checkedForRun.add(rc);

  const timeoutMs = opts.timeoutMs ?? SKILL_CHECK_TIMEOUT_MS;
  const concurrency = opts.concurrency ?? SKILL_CHECK_CONCURRENCY;
  const pairLimit = opts.pairLimit ?? SKILL_PAIR_LIMIT;

  const ctrl = new AbortController();
  const onBaseAbort = () => ctrl.abort();
  if (baseSignal.aborted) return { checked: 0, pairs: 0, aborted: true };
  baseSignal.addEventListener("abort", onBaseAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  let checkedCount = 0;
  let pairCount = 0;
  let budgetStopped = false;

  const models = skillCheckModels(rc.opts.skillChecks, rc.opts.reviewer, rc.opts.model);
  const makeAsk = (p: Provider, purpose: string, model: string | undefined, markTransport: () => void): AskModel => {
    return async ({ system, user, maxOutputTokens, signal }) => {
      const res = await sendBudgetedCall(rc, p, nodeId, [{ kind: "user_text", text: user }], baseSignal, {
        noTools: true,
        purpose,
        idPrefix: "skillcheck",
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
        markTransport();
        throw new Error(res.error ?? "skill check call failed");
      }
      return { text: res.text, model: res.model };
    };
  };

  try {
    const needed = skills.checksNeeded();
    if (needed.length > 0 && !ctrl.signal.aborted) {
      await runPool(needed, concurrency, ctrl.signal, async (skill) => {
        if (ctrl.signal.aborted || budgetStopped) return;
        let sawTransportError = false;
        const mark = () => {
          sawTransportError = true;
        };
        const primary = makeAsk(provider, "skill_check", models.primary, mark);
        const fallback = makeAsk(opts.fallbackProvider ?? provider, "skill_check", models.second, mark);
        const result = await checkSkill(skill, primary, fallback, {
          signal: ctrl.signal,
          timeoutMs,
        });
        if (budgetStopped || baseSignal.aborted) return;
        if (ctrl.signal.aborted) {
          skills.noteCheckFailure(skill.hash);
          return;
        }
        if (result.outcome === "unchecked" && sawTransportError) {
          skills.noteCheckFailure(skill.hash);
          return;
        }
        skills.checkStore.saveCheck(result);
        checkedCount++;
      });
      skills.refresh(undefined, { keepNotices: true });
    }

    if (!ctrl.signal.aborted && !budgetStopped) {
      const pairs = skills.pairCandidates(pairLimit);
      if (pairs.length > 0) {
        await runPool(pairs, concurrency, ctrl.signal, async (pair) => {
          if (ctrl.signal.aborted || budgetStopped) return;
          const primary = makeAsk(provider, "skill_pair", models.primary, () => {});
          const fallback = makeAsk(opts.fallbackProvider ?? provider, "skill_pair", models.second, () => {});
          const verdict = await comparePair(pair.a, pair.b, primary, fallback, {
            signal: ctrl.signal,
            timeoutMs,
          });
          if (ctrl.signal.aborted || budgetStopped || verdict === null) return;
          skills.checkStore.savePair(verdict);
          pairCount++;
        });
        skills.refresh(undefined, { keepNotices: true });
      }
    }
  } finally {
    clearTimeout(timer);
    baseSignal.removeEventListener("abort", onBaseAbort);
  }

  return { checked: checkedCount, pairs: pairCount, aborted: ctrl.signal.aborted };
}
