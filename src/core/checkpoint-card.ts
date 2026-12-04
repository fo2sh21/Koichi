import { readDbBlob } from "./db-blobs.ts";
import { scrubSecrets } from "./event-log.ts";
import type { SqlDb as Database } from "./sqlite.ts";
import { diffTrees } from "./store/diff.ts";

export const CARD_MAX_WORDS = 60;
export const CARD_MAX_CHARS = 1000;

const TERMINAL = ["run.completed", "run.failed", "run.done_unverified", "run.interrupted"];

export interface CardSource {
  id: number;
  run_id: string;
  seq: number;
  tree_ref: string | null;
  verifier: string | null;
  irreversible: string | null;
}

function words(text: string, max: number): string {
  const w = text.trim().split(/\s+/).filter((x) => x !== "");
  return w.length <= max ? w.join(" ") : `${w.slice(0, max).join(" ")}…`;
}

function finalMessage(db: Database, runId: string, afterSeq: number): string | null {
  const rows = db
    .query("SELECT payload FROM events WHERE run_id = ? AND kind = 'transcript.append' AND seq > ? ORDER BY seq DESC")
    .all(runId, afterSeq) as { payload: string }[];
  for (const r of rows) {
    let items: unknown;
    try {
      items = (JSON.parse(r.payload) as { items?: unknown }).items;
    } catch {
      continue;
    }
    if (!Array.isArray(items)) continue;
    for (let i = items.length - 1; i >= 0; i--) {
      const meta = items[i] as { itemKind?: unknown; blobRef?: unknown };
      if (meta.itemKind !== "assistant" || typeof meta.blobRef !== "string") continue;
      try {
        const item = JSON.parse(readDbBlob(db, meta.blobRef).toString("utf8")) as { text?: unknown };
        if (typeof item.text === "string" && item.text.trim() !== "") return item.text;
      } catch {}
    }
  }
  return null;
}

function changedFiles(db: Database, stateDir: string, c: CardSource): string[] | null {
  if (c.tree_ref === null) return null;
  const next = db
    .query("SELECT tree_ref FROM checkpoints WHERE run_id = ? AND id > ? AND tree_ref IS NOT NULL AND COALESCE(trigger, '') NOT IN ('PRE_RESTORE', 'EXTERNAL_USER_EDIT') ORDER BY id DESC LIMIT 1")
    .get(c.run_id, c.id) as { tree_ref: string } | null;
  if (!next) return null;
  try {
    return diffTrees(stateDir, c.tree_ref, next.tree_ref).map((d) => d.rel);
  } catch {
    return null;
  }
}

function verifierText(json: string | null): string | null {
  if (json === null) return null;
  try {
    const v = JSON.parse(json) as { ok?: unknown; label?: unknown };
    if (typeof v.ok !== "boolean") return null;
    return `verifier ${v.ok ? "passed" : "failed"}${typeof v.label === "string" ? ` (${v.label})` : ""}`;
  } catch {
    return null;
  }
}

function flagText(json: string | null): string | null {
  if (json === null) return null;
  try {
    const v = JSON.parse(json) as { kind?: unknown }[];
    if (!Array.isArray(v) || v.length === 0) return null;
    return `not undoable: ${[...new Set(v.map((f) => String(f.kind)))].join(", ")}`;
  } catch {
    return null;
  }
}

export function buildCard(db: Database, stateDir: string, c: CardSource): string | null {
  const done = db
    .query(`SELECT 1 AS one FROM events WHERE run_id = ? AND kind IN (${TERMINAL.map(() => "?").join(",")}) LIMIT 1`)
    .get(c.run_id, ...TERMINAL);
  if (!done) return null;
  const parts: string[] = [];
  const goal = finalMessage(db, c.run_id, c.seq);
  if (goal !== null) parts.push(words(goal, 25));
  const files = changedFiles(db, stateDir, c);
  if (files !== null) {
    parts.push(files.length === 0 ? "No files changed." : `Files: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ` +${files.length - 5} more` : ""}.`);
  }
  const v = verifierText(c.verifier);
  if (v !== null) parts.push(`${v}.`);
  const f = flagText(c.irreversible);
  if (f !== null) parts.push(`${f}.`);
  if (parts.length === 0) return null;
  return String(scrubSecrets(words(parts.join(" "), CARD_MAX_WORDS)) ?? "").slice(0, CARD_MAX_CHARS);
}

export function checkpointCard(db: Database, stateDir: string, c: CardSource & { card: string | null }): string | null {
  if (c.card !== null) return c.card;
  const card = buildCard(db, stateDir, c);
  if (card === null) return null;
  try {
    db.query("UPDATE checkpoints SET card = ? WHERE id = ? AND card IS NULL").run(card, c.id);
  } catch {}
  return card;
}
