import type { LogEvent } from "../core/event-log.ts";

export interface CacheTurnReport {
  seq: number;
  promptTokens: number;
  cacheReadTokens: number;
  hitRatio: number;
  purpose?: string;
}

export interface CacheAuditReport {
  turns: number;
  promptTokens: number;
  cacheReadTokens: number;
  hitRatio: number | null;
  perTurn: CacheTurnReport[];
}

const finiteNum = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export function auditCache(events: readonly LogEvent[]): { cache: CacheAuditReport; findings: string[] } {
  const perTurn: CacheTurnReport[] = [];
  const findings: string[] = [];
  let totalPrompt = 0;
  let totalCached = 0;

  for (const e of events) {
    if (e.kind !== "model.response") continue;
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(e.payload);
      if (typeof parsed !== "object" || parsed === null) continue;
      payload = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const usage = payload.usage;
    if (typeof usage !== "object" || usage === null) continue;
    const u = usage as Record<string, unknown>;
    const cacheReadTokens = finiteNum(u.cacheReadTokens);
    if (cacheReadTokens === undefined) continue;

    const promptTokens = finiteNum(payload.promptTokens) ?? finiteNum(u.inputTokens);
    if (promptTokens === undefined) {
      findings.push(`model.response at seq=${e.seq} has cacheReadTokens without promptTokens or inputTokens`);
      continue;
    }
    if (cacheReadTokens < 0 || promptTokens < 0) {
      findings.push(
        `model.response at seq=${e.seq} has negative token counts (cacheReadTokens=${cacheReadTokens}, promptTokens=${promptTokens})`,
      );
    } else if (cacheReadTokens > promptTokens) {
      findings.push(`model.response at seq=${e.seq} has cacheReadTokens (${cacheReadTokens}) > promptTokens (${promptTokens})`);
    }

    const hitRatio = promptTokens > 0 ? cacheReadTokens / promptTokens : 0;
    const purpose = typeof payload.purpose === "string" && payload.purpose !== "" ? payload.purpose : undefined;
    perTurn.push({
      seq: e.seq,
      promptTokens,
      cacheReadTokens,
      hitRatio,
      ...(purpose !== undefined ? { purpose } : {}),
    });
    totalPrompt += promptTokens;
    totalCached += cacheReadTokens;
  }

  return {
    cache: {
      turns: perTurn.length,
      promptTokens: totalPrompt,
      cacheReadTokens: totalCached,
      hitRatio: perTurn.length === 0 || totalPrompt <= 0 ? null : totalCached / totalPrompt,
      perTurn,
    },
    findings,
  };
}
