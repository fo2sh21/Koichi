import type { SqlDb as Database } from "../../core/sqlite.ts";
import type { IrreversibleFlag } from "../../core/irreversible-flags.ts";

export interface RewindRowSource {
  id: number;
  run_id: string;
  label: string | null;
  ts: string;
  seq: number;
}

export function rewindRow(db: Database, turnByRun: ReadonlyMap<string, number>, r: RewindRowSource) {
  if (r.label === "PRE_TURN") {
    const turn = turnByRun.get(r.run_id);
    return {
      checkpointId: String(r.id),
      turnId: r.run_id,
      at: r.ts,
      label: turn !== undefined ? `turn ${turn} start` : "turn start",
    };
  }
  if (r.label === "PRE_EXEC") {
    try {
      const toolRow = db
        .query(
          "SELECT payload FROM events WHERE run_id = ? AND seq < ? AND kind IN ('tool.approved', 'tool.proposed') ORDER BY seq DESC LIMIT 1",
        )
        .get(r.run_id, r.seq) as { payload: string } | null;
      if (toolRow) {
        const rec = JSON.parse(toolRow.payload) as { tool?: unknown; args?: unknown };
        if (typeof rec.tool === "string") {
          const args = (rec.args ?? {}) as Record<string, unknown>;
          const path = typeof args["path"] === "string" ? (args["path"] as string) : null;
          return {
            checkpointId: String(r.id),
            turnId: r.run_id,
            at: r.ts,
            label: path ? `${rec.tool} ${path}` : rec.tool,
          };
        }
      }
    } catch {}
  }
  return {
    checkpointId: String(r.id),
    turnId: r.run_id,
    at: r.ts,
    ...(r.label ? { label: r.label } : {}),
  };
}

export function rowFlags(json: string | null): Pick<IrreversibleFlag, "kind" | "tool" | "seq" | "runId">[] {
  if (json === null) return [];
  try {
    const v = JSON.parse(json) as unknown;
    if (!Array.isArray(v)) return [];
    return v.map((f: IrreversibleFlag) => ({ kind: f.kind, tool: f.tool, seq: f.seq, runId: f.runId }));
  } catch {
    return [];
  }
}

export function rowVerifier(json: string | null): { ok: boolean; label: string; kind: string } | null {
  if (json === null) return null;
  try {
    const v = JSON.parse(json) as { ok?: unknown; label?: unknown; kind?: unknown };
    if (typeof v.ok !== "boolean" || typeof v.label !== "string" || typeof v.kind !== "string") return null;
    return { ok: v.ok, label: v.label, kind: v.kind };
  } catch {
    return null;
  }
}
