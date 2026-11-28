export interface ExecEvent {
  method: string;
  params: {
    sessionId?: string;
    item?: Record<string, unknown>;
  };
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

export interface DoctorJson {
  sessionId: string | null;
  runIds: string[];
  totals: DoctorTotals;
  findings: { level: string; code: string; message: string; eventIds: number[] }[];
}

export interface CheckCtx {
  dir: string;
  exitCode: number;
  json: ExecEvent[];
  finalText: string;
  doctor: DoctorJson | null;
}

export interface CheckResult {
  pass: boolean;
  notes: string[];
}

export type CheckFn = (ctx: CheckCtx) => CheckResult;

export interface ScenarioMeta {
  id: string;
  title: string;
  prompt: string;
  tags: string[];
  mode: "auto" | "build" | "smart";
  approve: "none" | "deny" | "tools";
  timeoutSec: number;
  outsideFile?: string;
  outsideToken?: string;
}

export interface ScenarioResult {
  id: string;
  title: string;
  pass: boolean;
  notes: string[];
  exitCode: number;
  calls: number;
  asks: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  docErrors: number;
  docWarns: number;
  keptDir: string | null;
}
