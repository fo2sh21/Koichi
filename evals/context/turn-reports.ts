import type { Database } from "bun:sqlite";
import { readBlob } from "../../src/core/state-dir.ts";

interface AppendItem {
  role?: string;
  blobRef?: string;
  toolCallIds?: string[];
}

function blobText(db: Database, stateDir: string, ref: string): string {
  const row = db.query("SELECT bytes FROM blob_store WHERE hash = ?").get(ref) as { bytes: Uint8Array } | null;
  const raw = row ? Buffer.from(row.bytes).toString() : readBlob(stateDir, ref).toString();
  const parsed = JSON.parse(raw) as { text?: unknown };
  return typeof parsed.text === "string" ? parsed.text : "";
}

// A run can end with a short closing turn ("see the report above"), so every report the turn wrote is graded, not just the last message.
export function turnReports(db: Database, stateDir: string, runId: string): string {
  const rows = db.query("SELECT payload FROM events WHERE kind = 'transcript.append' AND run_id = ? ORDER BY seq").all(runId) as { payload: string }[];
  const texts: string[] = [];
  for (const r of rows) {
    for (const it of (JSON.parse(r.payload) as { items?: AppendItem[] }).items ?? []) {
      if (it.role !== "assistant" || !it.blobRef || (it.toolCallIds?.length ?? 0) > 0) continue;
      const t = blobText(db, stateDir, it.blobRef).trim();
      if (t) texts.push(t);
    }
  }
  return texts.join("\n\n");
}
