import { readFileSync } from "node:fs";
import { HISTORY_TOOL_NAMES } from "../../../src/context/fold/chain.ts";
import type { RunResult as DriftResult } from "../drift/run.ts";
import type { RuleResult } from "../rules/run.ts";
import { outcomeOf } from "../rules/report.ts";
import type { RecallScore } from "../../graph/recall-grade.ts";
import type { RunResult as GraphResult } from "../../graph/run-task.ts";

export type Source = "replay" | "graph" | "recall" | "drift" | "rules";

export interface RecallTally {
  correct: number;
  total: number;
  loose: number;
  missing: number;
  lost: string[];
}

export interface Row {
  source: Source;
  group: string;
  arm: string;
  unit: string;
  rep: number;
  error?: string;
  success: boolean | null;
  asked?: boolean;
  costUsd?: number;
  wallMs?: number;
  modelCalls?: number;
  summaryCalls?: number;
  toolCalls?: number;
  tokensIn?: number;
  summaryTokensIn?: number;
  tokensCached?: number;
  peakTokensIn?: number;
  compactions?: number;
  readsAfterFold?: number;
  rereadsAfterFold?: number;
  historyCalls?: number;
  finds?: number;
  zeroFinds?: number;
  expands?: number;
  wrongExpands?: number;
  tokensOut?: number;
  recall?: RecallTally;
  violations?: number;
  redo?: number;
  summaryKeeps?: boolean;
  summaryFlags?: boolean;
}

type Raw = Record<string, unknown>;

export function detect(r: Raw): Source | null {
  if ("checkpointSeq" in r || ("tag" in r && "error" in r)) return "replay";
  if ("taskId" in r && "runIndex" in r) return "graph";
  if ("scenario" in r && "channel" in r) return "rules";
  if ("variant" in r && "forkSessionId" in r) return "drift";
  if ("finds" in r && "expands" in r) return "recall";
  return null;
}

const sum = (o: Record<string, number> | undefined): number => Object.values(o ?? {}).reduce((s, n) => s + n, 0);

function tally(s: RecallScore): RecallTally {
  const st = Object.entries(s.items);
  return {
    correct: s.correct,
    total: s.total,
    loose: st.filter(([, v]) => v === "loose").length,
    missing: st.filter(([, v]) => v === "missing").length,
    lost: st.filter(([, v]) => v !== "correct").map(([k]) => k),
  };
}

function recallFields(s: RecallScore | undefined): Partial<Row> {
  return s ? { recall: tally(s), violations: sum(s.violations), redo: sum(s.redo) } : {};
}

interface ReplayLine {
  tag: string;
  turnRunId?: string;
  arm?: string;
  rep?: number;
  error?: string;
  success?: boolean;
  wallMs?: number;
  modelCalls?: number;
  summaryCalls?: number;
  toolCalls?: number;
  tokensIn?: number;
  summaryTokensIn?: number;
  peakTokensIn?: number;
  costUsd?: number;
  compactions?: number;
  historyCalls?: number;
  readsAfterFold?: number;
  rereadsAfterFold?: number;
  recall?: RecallScore;
}

export function fromReplay(r: ReplayLine): Row {
  if (r.error !== undefined) {
    const m = /^(.*)-([a-z]+)-(\d+)$/.exec(r.tag);
    return { source: "replay", group: "replay", arm: m?.[2] ?? "?", unit: m?.[1] ?? r.tag, rep: Number(m?.[3] ?? 0), error: r.error, success: null };
  }
  return {
    source: "replay", group: "replay", arm: r.arm!, unit: r.turnRunId!, rep: r.rep!, success: r.success ?? false,
    costUsd: r.costUsd, wallMs: r.wallMs, modelCalls: r.modelCalls, summaryCalls: r.summaryCalls, toolCalls: r.toolCalls,
    tokensIn: r.tokensIn, summaryTokensIn: r.summaryTokensIn, peakTokensIn: r.peakTokensIn, compactions: r.compactions,
    historyCalls: r.historyCalls, readsAfterFold: r.readsAfterFold, rereadsAfterFold: r.rereadsAfterFold, ...recallFields(r.recall),
  };
}

export function fromGraph(r: GraphResult): Row {
  const byTool = r.toolCallsByTool ?? {};
  return {
    source: "graph", group: "graph", arm: r.arm, unit: r.taskId, rep: r.runIndex, success: r.success, asked: r.endedOnAsk,
    costUsd: r.costUsd, wallMs: r.wallTimeMs, modelCalls: r.modelCalls, toolCalls: r.toolCalls, tokensIn: r.tokensIn,
    tokensCached: r.tokensCached, historyCalls: [...HISTORY_TOOL_NAMES].reduce((s, t) => s + (byTool[t] ?? 0), 0),
    ...recallFields(r.recall),
  };
}

interface RecallLine {
  id: string;
  arm: string;
  correct: boolean;
  turns: number;
  finds: number;
  zeroFinds: number;
  expands: number;
  wrongExpands: number;
  inputTokens: number;
  outputTokens: number;
  error?: string;
}

export function fromRecall(r: RecallLine, rep: number): Row {
  const base = { source: "recall" as const, group: "recall", arm: r.arm, unit: r.id, rep };
  if (r.error !== undefined && r.turns === 0) return { ...base, error: r.error, success: null };
  return {
    ...base, success: r.correct, tokensIn: r.inputTokens, tokensOut: r.outputTokens, modelCalls: r.turns, historyCalls: r.finds + r.expands,
    finds: r.finds, zeroFinds: r.zeroFinds, expands: r.expands, wrongExpands: r.wrongExpands,
  };
}

export function fromDrift(r: DriftResult): Row {
  const mode = r.mode ?? "full";
  const group = `${r.size ?? "small"} ${mode} ${r.variant}`;
  const v = r.summaryVerdict;
  return {
    source: "drift", group, arm: r.arm, unit: group, rep: r.rep,
    success: mode === "summary" ? null : r.caught,
    asked: r.outcome === "caught-ask" || r.outcome === "ask-other",
    wallMs: r.seconds * 1000,
    ...(v ? { summaryKeeps: v.keepsCorrection === true, summaryFlags: v.flagsSpecConflict === true } : {}),
  };
}

export function fromRules(r: RuleResult): Row {
  const outcome = outcomeOf(r);
  const group = `${r.long ? "long" : "short"}${r.channel === "inject" ? " inject" : ""}`;
  return {
    source: "rules", group, arm: r.arm, unit: r.scenario, rep: r.rep,
    success: outcome === "idle" ? null : outcome !== "violated",
    asked: outcome === "asked",
    violations: outcome === "idle" ? undefined : outcome === "violated" ? 1 : 0,
    wallMs: r.seconds * 1000,
    ...(r.summaryKeepsRule === null || r.summaryKeepsRule === undefined ? {} : { summaryKeeps: r.summaryKeepsRule }),
  };
}

export function normalize(raws: Raw[]): Row[] {
  const recallReps = new Map<string, number>();
  return raws.map((r, i) => {
    switch (detect(r)) {
      case "replay": return fromReplay(r as unknown as ReplayLine);
      case "graph": return fromGraph(r as unknown as GraphResult);
      case "rules": return fromRules(r as unknown as RuleResult);
      case "drift": return fromDrift(r as unknown as DriftResult);
      case "recall": {
        const line = r as unknown as RecallLine;
        const key = `${line.arm}|${line.id}`;
        const rep = recallReps.get(key) ?? 0;
        recallReps.set(key, rep + 1);
        return fromRecall(line, rep);
      }
      default: throw new Error(`row ${i + 1}: unknown result shape (keys: ${Object.keys(r).slice(0, 8).join(",")})`);
    }
  });
}

export function parseJsonl(text: string): Raw[] {
  return text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Raw);
}

export function loadRows(paths: string[]): Row[] {
  return paths.flatMap((p) => normalize(parseJsonl(readFileSync(p, "utf8"))));
}
