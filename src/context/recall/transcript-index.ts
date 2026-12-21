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
  originByBlob: Map<string, number>;
}

// A fork carries its source's items in one append at its start, so an item's origin is its first append in the oldest hop, and only an append right after a tool.result names that result.
export function transcriptIndex(db: Database, h: ChainHistory): TranscriptIndex {
  const rows: AppendRow[] = [];
  const resultSeqByCall = new Map<string, number>();
  const originByBlob = new Map<string, number>();
  for (const hop of h.hops) {
    const results = new Set(
      (db.query("SELECT seq FROM events WHERE run_id = ? AND kind = 'tool.result' AND seq < ?").all(hop.runId, hop.until) as { seq: number }[]).map((r) => r.seq),
    );
    const hopRows = db
      .query(
        "SELECT t.seq AS seq, t.blob_ref AS blobRef, t.item_kind AS kind, t.tool_call_id AS callId, t.source AS source FROM proj_transcript t JOIN events e ON e.run_id = t.run_id AND e.seq = t.seq WHERE t.run_id = ? AND t.seq < ? AND e.kind = 'transcript.append' ORDER BY t.seq, t.idx",
      )
      .all(hop.runId, hop.until) as AppendRow[];
    for (const r of hopRows) {
      if (originByBlob.has(r.blobRef)) continue;
      const seq = hop.offset + r.seq;
      originByBlob.set(r.blobRef, seq);
      rows.push({ ...r, seq });
      if (r.kind === "tool_result" && r.callId !== null && !resultSeqByCall.has(r.callId) && results.has(r.seq - 1)) {
        resultSeqByCall.set(r.callId, seq - 1);
      }
    }
  }
  return { rows, resultSeqByCall, originByBlob };
}
