import { fileStem } from "./extract.ts";
import { type Def, definitionsOf, lineList, lineNumbers, MAX_DEFS, referencesTo } from "./relations.ts";
import type { IndexService } from "./service.ts";

const SHOWN_DEFS = 6;
const SHOWN_USERS = 3;

interface Group {
  path: string;
  defs: Def[];
  users: Map<string, Uint8Array[]>;
  asked: boolean;
}

/** For a name defined too often to list: each using file is matched to the one definition file it imports. */
export async function manyDefinitionsView(svc: IndexService, name: string, asking?: string): Promise<string | null> {
  if (svc.dirty) await svc.refresh();
  const defs = definitionsOf(svc, name);
  if (defs.length <= MAX_DEFS) return null;
  const groups = new Map<string, Group>();
  const byStem = new Map<string, Group[]>();
  for (const d of defs) {
    let g = groups.get(d.path);
    if (!g) {
      g = { path: d.path, defs: [], users: new Map(), asked: d.path === asking };
      groups.set(d.path, g);
      byStem.set(fileStem(d.path), [...(byStem.get(fileStem(d.path)) ?? []), g]);
    }
    g.defs.push(d);
  }
  const imports = svc.db.query("SELECT stem FROM file_imports WHERE file_id = ?");
  const importedBy = (fileId: number): Group[] => (imports.all(fileId) as { stem: string }[]).flatMap((s) => byStem.get(s.stem) ?? []);
  const unclear = new Set<string>();
  for (const r of referencesTo(svc, name)) {
    if (groups.has(r.path)) continue;
    const hit = importedBy(r.id);
    if (hit.length === 1) hit[0]!.users.set(r.path, [...(hit[0]!.users.get(r.path) ?? []), r.lines]);
    else unclear.add(r.path);
  }
  const own = asking ? (svc.db.query("SELECT id FROM files WHERE path = ?").get(asking) as { id: number } | null) : null;
  if (own) for (const g of importedBy(own.id)) g.asked = true;

  const sorted = [...groups.values()].sort((a, b) => Number(b.asked) - Number(a.asked) || b.users.size - a.users.size || (a.path < b.path ? -1 : 1));
  const shown = sorted.slice(0, SHOWN_DEFS);
  const out = [`${name}: ${defs.length} definitions in ${groups.size} files. Each using file is matched to the definition it imports.`];
  for (const g of shown) {
    const d = g.defs[0]!;
    const more = g.defs.length > 1 ? ` (+${g.defs.length - 1} more here)` : "";
    const users = [...g.users].slice(0, SHOWN_USERS).map(([path, blobs]) => `${path} ${lineList([...new Set(blobs.flatMap(lineNumbers))].sort((a, b) => a - b))}`);
    const rest = g.users.size > SHOWN_USERS ? `, +${g.users.size - SHOWN_USERS} files` : "";
    out.push(`def ${d.handle} L${d.line}-${d.endLine}${more}${users.length > 0 ? `: used in ${users.join("; ")}${rest}` : ": no importing file found"}`);
  }
  if (sorted.length > shown.length) out.push(`(+${sorted.length - shown.length} more defining files)`);
  if (unclear.size > 0) out.push(`${unclear.size} more file${unclear.size === 1 ? " uses" : "s use"} the name, but which definition is unclear`);
  return out.join("\n");
}
