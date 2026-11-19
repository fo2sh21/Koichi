export interface QuotaWindow {
  id: string;
  percent: number;
  resetsAt: string | null;
  limited: boolean;
  confidence: "reported" | "estimated";
}

export interface QuotaBalance {
  currency: string;
  amount: number;
  available: boolean;
}

export type QuotaErrorKind = "no_plan" | "auth" | "http" | "network" | "timeout" | "malformed";

export type QuotaReading =
  | { source: string; fetchedAtMs: number; windows: QuotaWindow[]; balances?: QuotaBalance[] }
  | { source: string; fetchedAtMs: number; error: { kind: QuotaErrorKind; status?: number; hint?: string } };

export interface QuotaSource {
  provider: string;
  read(): Promise<QuotaReading>;
}

export interface QuotaGate {
  sources: QuotaSource[];
  chain?: readonly string[];
  stopAtPercent: number;
  minBalance: number;
  everyTurns: number;
}
