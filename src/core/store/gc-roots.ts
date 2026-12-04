import type { SqlDb as Database } from "../sqlite.ts";
import { readManifest } from "../state-dir.ts";
import { listJournalsLenient } from "./restore-journal.ts";
import { readObject } from "./packs.ts";
import { parseTree } from "./tree.ts";

const HEX64 = /[0-9a-f]{64}/g;

function collectHexStrings(text: string, out: Set<string>): void {
  HEX64.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HEX64.exec(text)) !== null) out.add(m[0]);
}

export function collectRoots(db: Database, stateDir: string): Set<string> {
  const roots = new Set<string>();
  const expiredEvents = new Set<number>(
    (
      db.query("SELECT event_id FROM checkpoints WHERE expired_at IS NOT NULL").all() as {
        event_id: number;
      }[]
    ).map((r) => r.event_id),
  );
  const events = db.query("SELECT id, kind, payload FROM events").all() as {
    id: number;
    kind: string;
    payload: string;
  }[];
  const manifestRefs = new Set<string>();
  for (const e of events) {
    if (e.kind === "checkpoint.created" && expiredEvents.has(e.id)) continue;
    if (typeof e.payload !== "string") continue;
    const found = new Set<string>();
    collectHexStrings(e.payload, found);
    for (const h of found) {
      roots.add(h);
      manifestRefs.add(h);
    }
  }
  for (const ref of manifestRefs) {
    let manifest: unknown;
    try {
      manifest = readManifest<unknown>(stateDir, ref);
    } catch {
      continue;
    }
    if (typeof manifest !== "object" || manifest === null) continue;
    const rec = manifest as { entries?: unknown; treeRef?: unknown };
    if (typeof rec.treeRef === "string" && /^[0-9a-f]{64}$/.test(rec.treeRef)) roots.add(rec.treeRef);
    if (Array.isArray(rec.entries)) {
      for (const entry of rec.entries) {
        if (typeof entry !== "object" || entry === null) continue;
        const er = entry as { blobRef?: unknown; sha256?: unknown };
        if (typeof er.blobRef === "string" && /^[0-9a-f]{64}$/.test(er.blobRef)) roots.add(er.blobRef);
        if (typeof er.sha256 === "string" && /^[0-9a-f]{64}$/.test(er.sha256)) roots.add(er.sha256);
      }
    }
  }
  const checkpointTrees = db.query(
    "SELECT tree_ref FROM checkpoints WHERE expired_at IS NULL AND tree_ref IS NOT NULL",
  ).all() as { tree_ref: string }[];
  const treeQueue: string[] = [];
  for (const row of checkpointTrees) {
    if (typeof row.tree_ref === "string" && /^[0-9a-f]{64}$/.test(row.tree_ref)) {
      roots.add(row.tree_ref);
      treeQueue.push(row.tree_ref);
    }
  }
  try {
    for (const j of listJournalsLenient(stateDir).journals) {
      if (j.preRestoreTree !== null) {
        roots.add(j.preRestoreTree);
        treeQueue.push(j.preRestoreTree);
      }
      if (j.targetTree !== null) {
        roots.add(j.targetTree);
        treeQueue.push(j.targetTree);
      }
      for (const op of j.ops) {
        if (op.kind === "write") {
          if (op.before !== null) roots.add(op.before);
          roots.add(op.after);
        } else if (op.kind === "delete") {
          roots.add(op.before);
        } else {
          roots.add(op.before);
          roots.add(op.after);
        }
      }
    }
  } catch {}
  for (const ref of manifestRefs) {
    if (roots.has(ref)) {
      try {
        const obj = readObject(stateDir, ref);
        if (obj.kind === "tree") treeQueue.push(ref);
      } catch {
      }
    }
  }
  const visitedTrees = new Set<string>();
  while (treeQueue.length > 0) {
    const hash = treeQueue.pop()!;
    if (visitedTrees.has(hash)) continue;
    visitedTrees.add(hash);
    let entries;
    try {
      const obj = readObject(stateDir, hash);
      if (obj.kind !== "tree") continue;
      entries = parseTree(obj.data);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if ((entry.kind === "f" || entry.kind === "t") && entry.hash !== null) {
        roots.add(entry.hash);
        if (entry.kind === "t" && !visitedTrees.has(entry.hash)) treeQueue.push(entry.hash);
      }
    }
  }
  return roots;
}
