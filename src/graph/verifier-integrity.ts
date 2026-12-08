import type { SqlDb as Database } from "../core/sqlite.ts";
import { getRollbackIntervals, isSeqRolledBack, type LogEvent } from "../core/event-log.ts";
import { collectActiveEffectRecords, type EffectRecord } from "./verifier-effects.ts";

export function verifyCompletionIntegrity(
  db: Database,
  runId: string,
  stateDir?: string,
  opts?: { tier?: "direct" | "plan" | "auto" },
): { ok: true } | { ok: false; unverifiedEventIds: number[]; reason: string } {
  const runRow = db.query("SELECT tier FROM runs WHERE id = ?").get(runId) as { tier: string } | null;
  const effectiveTier = opts?.tier ?? runRow?.tier ?? "direct";
  const isAuto = effectiveTier === "auto";

  const events = db
    .query(
      "SELECT id, seq, actor, kind, payload FROM events WHERE run_id = ? AND kind IN ('rollback.completed', 'unconfirmed_effect', 'tool.result', 'ask.resolved', 'verifier.passed', 'verifier.no_change') ORDER BY seq ASC",
    )
    .all(runId) as LogEvent[];
  const intervals = getRollbackIntervals(events);

  for (const e of events) {
    if (isSeqRolledBack(e.seq, intervals)) continue;
    if (e.kind === "unconfirmed_effect") {
      return {
        ok: false,
        unverifiedEventIds: [e.id],
        reason: `unverified_effect: unconfirmed_effect (event ${e.id}) prevents succeeded status`,
      };
    }
  }

  const activeEffects = collectActiveEffectRecords(db, runId, stateDir);
  if (activeEffects.length === 0) return { ok: true };

  const unchangedTreeIds = new Set<number>();
  for (const e of events) {
    if (e.kind !== "verifier.no_change" || e.actor !== "kernel" || isSeqRolledBack(e.seq, intervals)) continue;
    try {
      const id = (JSON.parse(e.payload) as { effectEventId?: unknown }).effectEventId;
      if (typeof id === "number") unchangedTreeIds.add(id);
    } catch {}
  }
  const validVerifiedEventIds = new Set<number>();
  const humanAckedUnverifiedIds = new Set<number>();
  const pathToVerifiedEffects = new Map<string, Set<number>>();
  const effectsById = new Map(activeEffects.map((x) => [x.eventId, x] as const));

  for (const e of events) {
    if (isSeqRolledBack(e.seq, intervals)) continue;
    if (e.kind === "tool.result") {
      const eff = effectsById.get(e.id);
      if (eff && eff.targetHash) {
        const priorSet = pathToVerifiedEffects.get(eff.targetHash);
        if (priorSet) {
          for (const oldId of priorSet) {
            validVerifiedEventIds.delete(oldId);
          }
          priorSet.clear();
        }
      }
    } else if (e.kind === "ask.resolved" && (e.actor === "user" || e.actor === "kernel") && !isAuto) {
      try {
        const p = JSON.parse(e.payload) as { ackUnverifiedEffectIds?: unknown; humanApprovalId?: unknown };
        if (typeof p.humanApprovalId === "string" && p.humanApprovalId.length > 0 && Array.isArray(p.ackUnverifiedEffectIds)) {
          for (const id of p.ackUnverifiedEffectIds) {
            if (typeof id === "number") humanAckedUnverifiedIds.add(id);
          }
        }
      } catch {}
    } else if (e.kind === "verifier.passed" && e.actor === "kernel") {
      try {
        const p = JSON.parse(e.payload) as {
          effectEventId?: number | null;
          coversEffectEventIds?: number[];
          verifiedPathHashes?: string[];
          verifierKind?: string;
        };
        const ids: number[] = [];
        if (typeof p.effectEventId === "number") ids.push(p.effectEventId);
        if (Array.isArray(p.coversEffectEventIds)) {
          for (const cid of p.coversEffectEventIds) {
            if (typeof cid === "number" && !ids.includes(cid)) ids.push(cid);
          }
        }
        const pathHashes = Array.isArray(p.verifiedPathHashes) ? p.verifiedPathHashes : [];
        for (const id of ids) {
          const eff = effectsById.get(id);
          if (!eff) continue;
          if (eff.targetHash && p.verifierKind !== "host_hook" && !pathHashes.includes(eff.targetHash)) {
            continue;
          }
          validVerifiedEventIds.add(id);
          const hashesToBind = eff.targetHash ? [eff.targetHash, ...pathHashes] : pathHashes;
          for (const ph of hashesToBind) {
            let s = pathToVerifiedEffects.get(ph);
            if (!s) {
              s = new Set();
              pathToVerifiedEffects.set(ph, s);
            }
            s.add(id);
          }
        }
      } catch {}
    }
  }

  const latestFileWriteByTargetHash = new Map<string, EffectRecord>();
  for (const eff of activeEffects) {
    if ((eff.effectClass === "file_write" || eff.tool === "write_file") && eff.targetHash) {
      latestFileWriteByTargetHash.set(eff.targetHash, eff);
    }
  }

  const unverifiedEventIds: number[] = [];
  for (const eff of activeEffects) {
    if (validVerifiedEventIds.has(eff.eventId)) continue;
    if (eff.effectClass === "process_spawn" && unchangedTreeIds.has(eff.eventId)) continue;
    if ((eff.effectClass === "file_write" || eff.tool === "write_file") && eff.targetHash) {
      const finalWrite = latestFileWriteByTargetHash.get(eff.targetHash);
      if (finalWrite && finalWrite.eventId !== eff.eventId && validVerifiedEventIds.has(finalWrite.eventId)) {
        continue;
      }
    }
    if (!isAuto && (eff.humanApprovalId || eff.policyAllowed) && eff.tool !== "write_file" && eff.effectClass !== "file_write") {
      continue;
    }
    if (!isAuto && humanAckedUnverifiedIds.has(eff.eventId)) {
      continue;
    }
    unverifiedEventIds.push(eff.eventId);
  }

  if (unverifiedEventIds.length > 0) {
    return {
      ok: false,
      unverifiedEventIds,
      reason: `unverified_effect: active effect event(s) [${unverifiedEventIds.join(", ")}] lack non-invalidated verifier.passed`,
    };
  }

  return { ok: true };
}
