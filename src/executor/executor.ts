import type { SqlDb as Database } from "../core/sqlite.ts";
import {
  startRun,
  setRunStatus,
  readRun,
  appendEvent,
  finishRun,
  budgetWindowStatus,
  sweepOrphans,
  type Tier,
  type LogEvent,
  type Actor,
} from "../core/event-log.ts";
import { check, type Mode } from "../gateway/gateway.ts";
import { defaultRegistry, type ToolRegistry } from "../tools/registry.ts";
import { rootRealOf, containedIn } from "../tools/contracts.ts";
import { resolve } from "node:path";

export interface SliceProposal {
  tool: string;
  args: unknown;
}

export interface SliceOptions {
  mode: Mode;
  projectRoot: string;
  alwaysAllow?: boolean;
  tier?: Tier;
  profile?: string;
  actor?: Actor;
  maxSteps?: number;
  maxTokens?: number;
  maxCostUsd?: number;
  notifyOnly?: boolean;
  stateDir?: string;
  registry?: ToolRegistry;
}

export interface SliceOutcome {
  runId: string;
  outcome: "succeeded" | "failed" | "denied" | "paused";
  terminal: boolean;
  maintenanceReadOnly?: boolean;
  pauseReason?: string;
  events: LogEvent[];
  error?: string;
}

const MAX_REASON_CHARS = 4096;
const MAX_TOOL_NAME_CHARS = 256;

function clip(s: string): string {
  return s.length > MAX_REASON_CHARS ? s.slice(0, MAX_REASON_CHARS) + "…[clipped]" : s;
}

function clipTool(tool: unknown): string {
  const s = typeof tool === "string" ? tool : String(tool);
  return s.length > MAX_TOOL_NAME_CHARS ? s.slice(0, MAX_TOOL_NAME_CHARS) + "…[clipped]" : s;
}

export function deepFreeze<T>(v: T, seen = new Set<object>()): T {
  if (v !== null && (typeof v === "object" || typeof v === "function")) {
    if (seen.has(v as object)) return v;
    seen.add(v as object);
    for (const k of Object.getOwnPropertyNames(v)) {
      deepFreeze((v as Record<string, unknown>)[k], seen);
    }
    Object.freeze(v);
  }
  return v;
}

function closeLogUnwritable(
  db: Database,
  runId: string,
  events: LogEvent[],
  detail: string,
): SliceOutcome {
  try {
    const end = finishRun(
      db,
      runId,
      "run.failed",
      { reason: "log_unwritable", detail: clip(detail) },
      "failed",
      { actor: "kernel" },
    );
    events.push(end);
    return { runId, outcome: "failed", terminal: true, events: readRunSafe(db, runId), error: detail };
  } catch {
    return {
      runId,
      outcome: "failed",
      terminal: true,
      maintenanceReadOnly: true,
      events,
      error: `log_unwritable: ${detail}`,
    };
  }
}

export function runSlice(db: Database, runId: string, proposal: SliceProposal, opts: SliceOptions): SliceOutcome {
  const events: LogEvent[] = [];
  const log = (fn: () => LogEvent): LogEvent | null => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const e = fn();
        events.push(e);
        return e;
      } catch {
        continue;
      }
    }
    return null;
  };
  let args: unknown;
  try {
    args = deepFreeze(structuredClone(proposal.args));
  } catch {
    return { runId, outcome: "failed", terminal: true, events, error: "proposal args are not serializable" };
  }
  try {
    startRun(db, runId, {
      tier: opts.tier ?? "direct",
      profile: opts.profile ?? "coding",
      maxSteps: opts.maxSteps,
      maxTokens: opts.maxTokens,
      maxCostUsd: opts.maxCostUsd,
    });
  } catch (e) {
    return closeLogUnwritable(
      db,
      runId,
      events,
      `run start unloggable: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  events.push(...readRunSafe(db, runId));
  try {
    sweepOrphans(db, runId, { stateDir: opts.stateDir });
  } catch (e) {
    return closeLogUnwritable(
      db,
      runId,
      events,
      `orphan sweep unloggable: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const ap = log(() => setRunStatus(db, runId, "approved", "kernel"));
  if (!ap) return closeLogUnwritable(db, runId, events, "approval state unloggable");
  const proposer: Actor = opts.actor ?? "model";
  let proposed: LogEvent | null = null;
  const deny = (reason: string): SliceOutcome => {
    const end = log(() =>
      finishRun(db, runId, "tool.denied", { tool: clipTool(proposal.tool), reason: clip(reason) }, "failed", {
        parentId: proposed?.id,
        actor: "kernel",
      }),
    );
    if (!end) return closeLogUnwritable(db, runId, events, "denial unloggable");
    return { runId, outcome: "denied", terminal: true, events: readRunSafe(db, runId) };
  };
  proposed = log(() =>
    appendEvent(db, runId, "tool.proposed", { tool: clipTool(proposal.tool), args }, { actor: proposer }),
  );
  if (!proposed) {
    proposed = log(() =>
      appendEvent(
        db,
        runId,
        "tool.proposed",
        { tool: clipTool(proposal.tool), args: "[withheld: proposal exceeded log cap]" },
        { actor: proposer },
      ),
    );
    if (!proposed) return closeLogUnwritable(db, runId, events, "proposal unloggable");
    return deny("proposal payload exceeds log cap");
  }
  const bwin = budgetWindowStatus(db, runId, { notifyOnly: opts.notifyOnly });
  if (bwin.shouldPause) {
    log(() =>
      appendEvent(
        db,
        runId,
        "budget.exceeded",
        {
          advisory: true,
          stepsUsed: bwin.stepsUsed,
          stepsMax: bwin.stepsMax,
          windowStepsUsed: bwin.windowStepsUsed,
          windowStepsMax: bwin.windowStepsMax,
          tokensUsed: bwin.tokensUsed,
          tokensMax: bwin.tokensMax,
          estimatedCostUsd: bwin.estimatedCostUsd,
          costMax: bwin.costMax,
          reasons: bwin.reasons,
        },
        { parentId: proposed.id, actor: "kernel" },
      ),
    );
    const pausedEv = log(() =>
      finishRun(
        db,
        runId,
        "run.paused",
        {
          reason: "budget_threshold",
          summary: `Paused at budget threshold (${bwin.reasons.join("; ")})`,
          reasons: bwin.reasons,
        },
        "paused",
        { parentId: proposed.id, actor: "kernel" },
      ),
    );
    if (!pausedEv) return closeLogUnwritable(db, runId, events, "budget pause unloggable");
    return {
      runId,
      outcome: "paused",
      terminal: false,
      pauseReason: "budget_threshold",
      events: readRunSafe(db, runId),
    };
  }
  const registry = opts.registry ?? defaultRegistry();
  const candidateDef = registry.tools.get(proposal.tool);
  if (candidateDef) {
    if (candidateDef.tier !== "read") {
      return deny(`runSlice only executes read-tier tools (${proposal.tool} has tier=${candidateDef.tier}; use GraphExecutor)`);
    }
  }
  let verdict: { verdict: "allow" | "deny" | "ask"; reason: string; abs?: string };
  try {
    verdict = check(proposal.tool, args, { ...opts, registry });
  } catch (e) {
    return deny(`gateway error: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (verdict.verdict !== "allow") return deny(verdict.reason);
  const def = registry.tools.get(proposal.tool);
  if (!def) {
    return deny("tool removed after check");
  }
  if (def.tier !== "read") {
    return deny(`runSlice only executes read-tier tools (${proposal.tool} has tier=${def.tier})`);
  }
  if (verdict.abs !== undefined) {
    const rootReal = rootRealOf(opts.projectRoot);
    if (!rootReal || !containedIn(rootReal, resolve(verdict.abs))) {
      return deny("verdict path failed kernel recheck");
    }
  }
  const approved = log(() =>
    appendEvent(
      db,
      runId,
      "tool.approved",
      { tool: proposal.tool, tier: def.tier, effectClass: def.effectClass ?? "read", args, abs: verdict.abs ?? null },
      { parentId: proposed.id, actor: "kernel" },
    ),
  );
  if (!approved) {
    const end = log(() =>
      finishRun(
        db,
        runId,
        "tool.denied",
        { tool: clipTool(proposal.tool), reason: "approval unloggable: payload too large" },
        "failed",
        { parentId: proposed.id, actor: "kernel" },
      ),
    );
    if (!end) return closeLogUnwritable(db, runId, events, "denial unloggable");
    return { runId, outcome: "denied", terminal: true, events: readRunSafe(db, runId) };
  }
  const running = log(() => setRunStatus(db, runId, "running", "kernel"));
  if (!running) return closeLogUnwritable(db, runId, events, "running state unloggable");
  let output: unknown;
  try {
    output = def.run(args, { projectRoot: opts.projectRoot, abs: verdict.abs, stateDir: opts.stateDir });
    if (output instanceof Promise) throw new Error("tool returned a Promise: the Phase 1 contract is synchronous");
  } catch (e) {
    const end = log(() =>
      finishRun(
        db,
        runId,
        "tool.result",
        { tool: clipTool(proposal.tool), ok: false, error: clip(e instanceof Error ? e.message : String(e)) },
        "failed",
        { parentId: approved.id, actor: "tool" },
      ),
    );
    if (!end) return closeLogUnwritable(db, runId, events, "failure result unloggable");
    return { runId, outcome: "failed", terminal: true, events: readRunSafe(db, runId) };
  }
  let end = log(() =>
    finishRun(
      db,
      runId,
      "tool.result",
      { tool: clipTool(proposal.tool), ok: true, output },
      "succeeded",
      { parentId: approved.id, actor: "tool" },
    ),
  );
  if (!end) {
    end = log(() =>
      finishRun(
        db,
        runId,
        "tool.result",
        { tool: clipTool(proposal.tool), ok: true, output: "[withheld: result exceeded log cap]" },
        "succeeded",
        { parentId: approved.id, actor: "tool" },
      ),
    );
  }
  if (!end) return closeLogUnwritable(db, runId, events, "result unloggable");
  return { runId, outcome: "succeeded", terminal: true, events: readRunSafe(db, runId) };
}

function readRunSafe(db: Database, runId: string): LogEvent[] {
  try {
    return readRun(db, runId);
  } catch {
    return [];
  }
}
