import type { IndexService } from "./service.ts";
import { splitIdentifier } from "./store.ts";

const STOP = new Set(
  "about after again also always because been before being both called calls change could does doing done each even every fails first from have into just keep keeps like make more most must need only other over should since some still such than that their them then there these they this those through under until when where which while with without would your fix it its the and for are but not you all any can has was what will who how why use used uses using one two".split(" "),
);

function words(text: string): string[] {
  const out = new Set<string>();
  for (const tok of text.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []) {
    for (const w of splitIdentifier(tok).split(" ")) {
      const lw = w.toLowerCase();
      if (lw.length >= 4 && !STOP.has(lw)) out.add(lw);
    }
  }
  return [...out].slice(0, 24);
}

function pathsIn(svc: IndexService, text: string): string[] {
  const out: string[] = [];
  for (const tok of text.match(/[\w./\\-]+\.[A-Za-z]{1,5}\b/g) ?? []) {
    const p = tok.replaceAll("\\", "/").replace(/^\.\//, "");
    if (svc.db.query("SELECT 1 FROM files WHERE path = ?").get(p) !== null) out.push(p);
  }
  return out;
}

export function taskFocusFiles(svc: IndexService, text: string, max = 5): string[] {
  const picked = new Set(pathsIn(svc, text));
  const ws = words(text);
  if (ws.length > 0 && picked.size < max) {
    const q = `{name split}: ${ws.map((w) => `"${w}"*`).join(" OR ")}`;
    const rows = svc.db
      .query(
        `SELECT f.path FROM nodes_fts JOIN nodes n ON n.id = nodes_fts.rowid JOIN files f ON f.id = n.file_id
         WHERE nodes_fts MATCH ? ORDER BY bm25(nodes_fts, 10.0, 4.0, 1.0), f.path LIMIT 200`,
      )
      .all(q) as { path: string }[];
    for (const r of rows) {
      if (picked.size >= max) break;
      picked.add(r.path);
    }
  }
  return [...picked].slice(0, max);
}
