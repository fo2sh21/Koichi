import type { SkillsConfig } from "../../config/operator.ts";
import { estimateTokens } from "../../context/measure.ts";
import { budgetWindowStatus } from "../../core/event-log.ts";
import type { ReviewerConfig } from "../../gateway/review/index.ts";
import type { Provider, Usage } from "../../providers/types.ts";
import { checkSkill, type AskModel } from "../../skills/check.ts";
import { MAX_OUTPUT_TOKENS } from "../../skills/model-call.ts";
import { comparePair } from "../../skills/pairs.ts";
import type { SimilarSkillPair } from "../../skills/index-search.ts";
import type { Skill } from "../../skills/types.ts";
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
const ESTIMATED_CHECK_COST_USD = 0.15;
const CHECK_SYSTEM_TOKENS = 1_000;
const CALLS_PER_CHECK = 2;

interface BudgetTicket {
  cost: number;
  tokens: number;
}

class CheckBudget {
  private readonly rc: RunContext;
  private fixedTokens: number;
  private observedCost: number | null = null;
  private observedTokens: number | null = null;
  private readonly active = new Set<BudgetTicket>();
  private reservedCost = 0;
  private reservedTokens = 0;
  private readonly waiters = new Set<() => void>();

  constructor(rc: RunContext, fixedTokens: number) {
    this.rc = rc;
    this.fixedTokens = fixedTokens;
  }

  setFixedTokens(tokens: number): void {
    this.fixedTokens = tokens;
  }

  observe(usage: Usage): void {
    const cost = usage.priceUsd ?? usage.providerCostUsd;
    if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) {
      this.observedCost = this.observedCost === null ? cost : Math.max(this.observedCost, cost);
    }
    const tokens = usage.inputTokens + usage.outputTokens;
    if (Number.isFinite(tokens) && tokens >= 0) {
      this.observedTokens = this.observedTokens === null ? tokens : Math.max(this.observedTokens, tokens);
    }
  }

  private fits(max: number | null, used: number, reserved: number, reserve: number, running: boolean): boolean {
    if (max === null) return true;
    const left = max - used;
    if (left <= 0) return false;
    if (left - reserved >= reserve) return true;
    return !running;
  }

  async acquire(signal: AbortSignal): Promise<BudgetTicket | null> {
    while (true) {
      if (signal.aborted) return null;
      const w = budgetWindowStatus(this.rc.db, this.rc.runId, { notifyOnly: this.rc.opts.notifyOnly });
      if (w.notifyOnly || (w.windowCostMax === null && w.windowTokensMax === null)) {
        const ticket = { cost: 0, tokens: 0 };
        this.active.add(ticket);
        return ticket;
      }
      const cost = CALLS_PER_CHECK * (this.observedCost ?? ESTIMATED_CHECK_COST_USD);
      const tokens = CALLS_PER_CHECK * (this.observedTokens ?? this.fixedTokens);
      const running = this.active.size > 0;
      const allowed =
        this.fits(w.windowCostMax, w.windowCostUsed, this.reservedCost, cost, running) &&
        this.fits(w.windowTokensMax, w.windowTokensUsed, this.reservedTokens, tokens, running);
      if (allowed) {
        const ticket = { cost, tokens };
        this.active.add(ticket);
        this.reservedCost += cost;
        this.reservedTokens += tokens;
        return ticket;
      }
      if (!running) return null;
      await this.wait(signal);
    }
  }

  release(ticket: BudgetTicket): void {
    if (!this.active.delete(ticket)) return;
    this.reservedCost -= ticket.cost;
    this.reservedTokens -= ticket.tokens;
    const list = [...this.waiters];
    this.waiters.clear();
    for (const wake of list) wake();
  }

  private wait(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        this.waiters.delete(done);
        signal.removeEventListener("abort", done);
        resolve();
      };
      this.waiters.add(done);
      signal.addEventListener("abort", done, { once: true });
      if (signal.aborted) done();
    });
  }
}

function observeProvider(provider: Provider, onUsage: (usage: Usage) => void): Provider {
  return {
    ...provider,
    send(req, signal) {
      return (async function* () {
        for await (const event of provider.send(req, signal)) {
          if (event.type === "usage") onUsage(event.usage);
          yield event;
        }
      })();
    },
  };
}

function skillCheckTokens(skills: readonly Skill[]): number {
  let input = 0;
  for (const skill of skills) input = Math.max(input, estimateTokens(String(skill.raw ?? "")));
  return input + CHECK_SYSTEM_TOKENS + MAX_OUTPUT_TOKENS;
}

function pairCheckTokens(pairs: readonly SimilarSkillPair[]): number {
  let input = 0;
  for (const pair of pairs) {
    input = Math.max(
      input,
      estimateTokens(String(pair.a.raw ?? "").slice(0, 6_000)) + estimateTokens(String(pair.b.raw ?? "").slice(0, 6_000)),
    );
  }
  return input + CHECK_SYSTEM_TOKENS + MAX_OUTPUT_TOKENS;
}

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
  const budget = new CheckBudget(rc, 0);
  const mainProvider = observeProvider(provider, (usage) => budget.observe(usage));
  const fallbackProvider = observeProvider(opts.fallbackProvider ?? provider, (usage) => budget.observe(usage));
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
  const withinBudget = async (work: () => Promise<void>): Promise<void> => {
    const ticket = await budget.acquire(ctrl.signal);
    if (ticket === null) {
      if (!ctrl.signal.aborted) {
        budgetStopped = true;
        ctrl.abort();
      }
      return;
    }
    try {
      await work();
    } finally {
      budget.release(ticket);
    }
  };

  try {
    const needed = skills.checksNeeded();
    if (needed.length > 0 && !ctrl.signal.aborted) {
      budget.setFixedTokens(skillCheckTokens(needed));
      await runPool(needed, concurrency, ctrl.signal, (skill) => withinBudget(async () => {
        if (ctrl.signal.aborted || budgetStopped) return;
        let sawTransportError = false;
        const mark = () => {
          sawTransportError = true;
        };
        const primary = makeAsk(mainProvider, "skill_check", models.primary, mark);
        const fallback = makeAsk(fallbackProvider, "skill_check", models.second, mark);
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
      }));
      skills.refresh(undefined, { keepNotices: true });
    }

    if (!ctrl.signal.aborted && !budgetStopped) {
      const pairs = skills.pairCandidates(pairLimit);
      if (pairs.length > 0) {
        budget.setFixedTokens(pairCheckTokens(pairs));
        await runPool(pairs, concurrency, ctrl.signal, (pair) => withinBudget(async () => {
          if (ctrl.signal.aborted || budgetStopped) return;
          const primary = makeAsk(mainProvider, "skill_pair", models.primary, () => {});
          const fallback = makeAsk(fallbackProvider, "skill_pair", models.second, () => {});
          const verdict = await comparePair(pair.a, pair.b, primary, fallback, {
            signal: ctrl.signal,
            timeoutMs,
          });
          if (ctrl.signal.aborted || budgetStopped || verdict === null) return;
          skills.checkStore.savePair(verdict);
          pairCount++;
        }));
        skills.refresh(undefined, { keepNotices: true });
      }
    }
  } finally {
    clearTimeout(timer);
    baseSignal.removeEventListener("abort", onBaseAbort);
  }

  return { checked: checkedCount, pairs: pairCount, aborted: ctrl.signal.aborted };
}
