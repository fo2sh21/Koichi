export interface QuotaWindow {
  id: string;
  percent: number;
  resetsAt: string | null;
  limited: boolean;
  confidence: "reported" | "estimated";
}

export type QuotaErrorKind = "no_plan" | "auth" | "http" | "network" | "timeout" | "malformed";

export type QuotaReading =
  | { source: string; fetchedAtMs: number; windows: QuotaWindow[] }
  | { source: string; fetchedAtMs: number; error: { kind: QuotaErrorKind; status?: number } };

export interface QuotaGate {
  read(): Promise<QuotaReading>;
  stopAtPercent: number;
  everyTurns: number;
}
