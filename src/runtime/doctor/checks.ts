import type { LogEvent } from "../../core/event-log.ts";
import type { SessionMeta } from "./load.ts";
import { checkToolFindings } from "./tool-checks.ts";
import { checkRunFindings, computeTotals } from "./run-checks.ts";

export type FindingLevel = "error" | "warn" | "info";

export interface Finding {
  level: FindingLevel;
  code: string;
  message: string;
  eventIds: number[];
  examples?: string[];
}

export interface DoctorTotals {
  modelCalls: number;
  toolCalls: number;
  toolCallsByTool: Record<string, number>;
  tokensIn: number;
  tokensCached: number;
  tokensNew: number;
  tokensOut: number;
  tokensReasoning: number;
  costUsd: number;
  cacheShare: number;
  wallTimeMs: number;
  modelCallsPerToolCall: number;
}

export interface DoctorCheckInput {
  sessionId: string | null;
  runIds: string[];
  eventsByRun: Map<string, LogEvent[]>;
  runStatuses: Map<string, string>;
  sessionMeta: SessionMeta | null;
}

export function runDoctorChecks(input: DoctorCheckInput): { totals: DoctorTotals; findings: Finding[] } {
  const totals = computeTotals(input);
  return { totals, findings: [...checkToolFindings(input), ...checkRunFindings(input, totals)] };
}
