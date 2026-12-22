import type { SqlDb as Database } from "../../core/sqlite.ts";
import type { ChainHistory } from "../fold/chain.ts";

export interface AppendRow {
  seq: number;
  blobRef: string;
  kind: string;
  callId: string | null;
  source: string;
}

export interface TranscriptIndex {
  rows: AppendRow[];
  resultSeqByCall: Map<string, number>;
  resultSeqByBlob: Map<string, number>;
  originByBlob: Map<string, number>;
  resultOriginByRow: Map<string, number>;
}

export function resultOrigin(ix: TranscriptIndex, blobRef: string, callId: string): number | undefined {
  return ix.resultSeqByBlob.get(blobRef) ?? ix.resultSeqByCall.get(callId);
}

export function rowResultOrigin(ix: TranscriptIndex, row: { seq: number; idx: number }): number | undefined {
  return ix.resultOriginByRow.get(`${row.seq}:${row.idx}`);
}

interface Meta {
  idx?: unknown;
  itemKind?: unknown;
  source?: unknown;
  blobRef?: unknown;
  toolCallId?: unknown;
}

interface ReplayRow {
  localSeq: number;
  idx: number;
  kind: string;
  callId: string | null;
  blobRef: string;
  source: string;
  origin: number | undefined;
}

function compatible(next: ReplayRow, old: ReplayRow): boolean {
  if (next.kind === old.kind) {
    if (next.kind === "tool_result") return next.callId === old.callId;
    return true;
  }
  return next.kind === "note" && old.kind === "assistant";
}

function inheritOrigins(next: readonly ReplayRow[], old: readonly ReplayRow[]): void {
  let oi = 0;
  for (const row of next) {
    let match = -1;
    for (let j = oi; j < old.length; j++) {
      const cand = old[j]!;
      if (cand.kind === row.kind && cand.callId === row.callId && cand.blobRef === row.blobRef) {
        match = j;
        break;
      }
    }
    if (match < 0) {
      for (let j = oi; j < old.length; j++) {
        if (compatible(row, old[j]!)) {
          match = j;
          break;
        }
      }
    }
    if (match >= 0) {
      row.origin = old[match]!.origin;
      oi = match + 1;
    }
  }
}

function rowsFromMeta(localSeq: number, items: readonly unknown[]): ReplayRow[] {
  const out: ReplayRow[] = [];
  for (const raw of items) {
    const m = raw as Meta;
    if (typeof m.idx !== "number" || typeof m.itemKind !== "string") continue;
    if (typeof m.blobRef !== "string" || typeof m.source !== "string") continue;
    out.push({
      localSeq,
      idx: m.idx,
      kind: m.itemKind,
      callId: typeof m.toolCallId === "string" ? m.toolCallId : null,
      blobRef: m.blobRef,
      source: m.source,
      origin: undefined,
    });
  }
  return out;
}

function parsePayload(payload: string): Record<string, unknown> | null {
  try {
    const p = JSON.parse(payload) as unknown;
    return p !== null && typeof p === "object" ? (p as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// A fork carries its source's items in one append at its start, so an item's origin is its first append in the oldest hop, and only an append right after a tool.result names that result.
export function transcriptIndex(db: Database, h: ChainHistory): TranscriptIndex {
  const rows: AppendRow[] = [];
  const resultSeqByCall = new Map<string, number>();
  const resultSeqByBlob = new Map<string, number>();
  const originByBlob = new Map<string, number>();
  const resultOriginByRow = new Map<string, number>();
  let parentLive: ReplayRow[] = [];
  for (let hi = 0; hi < h.hops.length; hi++) {
    const hop = h.hops[hi]!;
    let carriedSeq: number | null = null;
    if (hi > 0) {
      const handover = db
        .query("SELECT seq FROM events WHERE run_id = ? AND kind = 'session.handover' AND actor = 'kernel' AND seq < ? ORDER BY seq LIMIT 1")
        .get(hop.runId, hop.until) as { seq: number } | null;
      if (handover !== null) {
        const prev = db
          .query("SELECT MAX(seq) AS seq FROM events WHERE run_id = ? AND kind = 'transcript.append' AND seq < ?")
          .get(hop.runId, handover.seq) as { seq: number | null };
        carriedSeq = prev.seq;
      }
    }
    const results = new Set(
      (db.query("SELECT seq FROM events WHERE run_id = ? AND kind = 'tool.result' AND seq < ?").all(hop.runId, hop.until) as { seq: number }[]).map((r) => r.seq),
    );
    const hopRows = db
      .query(
        "SELECT t.seq AS seq, t.blob_ref AS blobRef, t.item_kind AS kind, t.tool_call_id AS callId, t.source AS source FROM proj_transcript t JOIN events e ON e.run_id = t.run_id AND e.seq = t.seq WHERE t.run_id = ? AND t.seq < ? AND e.kind = 'transcript.append' ORDER BY t.seq, t.idx",
      )
      .all(hop.runId, hop.until) as AppendRow[];
    for (const r of hopRows) {
      if (carriedSeq !== null && r.seq === carriedSeq && originByBlob.has(r.blobRef)) continue;
      const seq = hop.offset + r.seq;
      if (!originByBlob.has(r.blobRef)) originByBlob.set(r.blobRef, seq);
      rows.push({ ...r, seq });
      if (r.kind === "tool_result" && r.callId !== null && results.has(r.seq - 1)) {
        resultSeqByCall.set(r.callId, seq - 1);
        resultSeqByBlob.set(r.blobRef, seq - 1);
      }
    }
    const events = db
      .query("SELECT seq, kind, payload FROM events WHERE run_id = ? AND seq < ? AND kind IN ('transcript.append', 'transcript.seeded', 'transcript.rewrite') ORDER BY seq")
      .all(hop.runId, hop.until) as { seq: number; kind: string; payload: string }[];
    let logical: ReplayRow[] = [];
    for (const ev of events) {
      const p = parsePayload(ev.payload);
      const items = Array.isArray(p?.items) ? (p.items as unknown[]) : [];
      const next = rowsFromMeta(ev.seq, items);
      if (ev.kind === "transcript.rewrite") {
        const sup = Array.isArray(p?.supersedes) ? (p.supersedes as unknown[]) : [];
        const supKeys = new Set<string>();
        for (const raw of sup) {
          const r = raw as { seq?: unknown; idx?: unknown };
          if (typeof r.seq === "number" && typeof r.idx === "number") supKeys.add(`${r.seq}:${r.idx}`);
        }
        const old = logical.filter((row) => supKeys.has(`${row.localSeq}:${row.idx}`));
        logical = logical.filter((row) => !supKeys.has(`${row.localSeq}:${row.idx}`));
        inheritOrigins(next, old);
        logical.push(...next);
        continue;
      }
      if (ev.kind === "transcript.append" && hi > 0 && carriedSeq !== null && ev.seq === carriedSeq) {
        inheritOrigins(next, parentLive);
      } else {
        for (const row of next) {
          if (row.kind === "assistant") row.origin = hop.offset + ev.seq;
          else if (row.kind === "tool_result" && results.has(ev.seq - 1)) row.origin = hop.offset + ev.seq - 1;
        }
      }
      logical.push(...next);
    }
    parentLive = logical;
    if (hi === h.hops.length - 1) {
      for (const row of logical) {
        if (row.kind === "tool_result" && row.origin !== undefined) resultOriginByRow.set(`${row.localSeq}:${row.idx}`, row.origin);
      }
    }
  }
  return { rows, resultSeqByCall, resultSeqByBlob, originByBlob, resultOriginByRow };
}
