import { fileLinks, type Links } from "./links.ts";
import { manyDefinitionsView } from "./many-definitions.ts";
import { type Def, definitionsOf, isTestPath, lineList, lineNumbers, MAX_DEFS, referencesTo } from "./relations.ts";
import type { IndexService } from "./service.ts";
import { fileText, IMPORT_START, importBlock, partial } from "./views.ts";

const MAX_SECOND_SYMBOLS = 40;
const MAX_FILES_READ = 300;
const MAX_CANDIDATES = 8;

export type GraphTarget = { kind: "file"; path: string } | { kind: "symbol"; name: string; defs: Def[] };

/** `named`: the file imports the target and names it without calling it, for example a constant or a callback. */
type Match = "import" | "named" | "name-only";

interface User {
  path: string;
  lines: number[];
  symbols: string[];
  match: Match;
}

export interface Dependents {
  title: string;
  direct: User[];
  second: { path: string; via: string }[];
  tests: { path: string; via?: string; match: Match }[];
  notes: string[];
}

class Lookup {
  readonly links: Links;
  readonly svc: IndexService;
  private readonly texts = new Map<string, string[]>();
  readsCut = false;

  constructor(svc: IndexService) {
    this.svc = svc;
    this.links = fileLinks(svc);
  }

  lines(path: string): string[] {
    const hit = this.texts.get(path);
    if (hit) return hit;
    if (this.texts.size >= MAX_FILES_READ) {
      this.readsCut = true;
      return [];
    }
    const lines = (fileText(this.svc, path) ?? "").split("\n");
    this.texts.set(path, lines);
    return lines;
  }

  symbolAt(path: string, line: number): string | null {
    const q = this.svc.db.query(
      "SELECT n.handle FROM nodes n JOIN files f ON f.id = n.file_id WHERE f.path = ? AND n.local = 0 AND n.start_line <= ? AND n.end_line >= ? ORDER BY n.end_line - n.start_line LIMIT 1",
    );
    return (q.get(path, line, line) as { handle: string } | null)?.handle ?? null;
  }
}

export async function resolveGraphTarget(svc: IndexService, text: string): Promise<{ target?: GraphTarget; candidates: string[] }> {
  if (svc.dirty) await svc.refresh();
  const wanted = text.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  const hash = wanted.indexOf("#");
  const file = hash >= 0 ? wanted.slice(0, hash) : wanted;
  const known = svc.db.query("SELECT path FROM files WHERE path = ?").get(file) !== null;
  if (known) await svc.verify([file]);
  if (hash >= 0) {
    const row = svc.db.query("SELECT nm.text AS name FROM nodes n JOIN names nm ON nm.id = n.name_id WHERE n.handle = ? AND n.local = 0").get(wanted) as { name: string } | null;
    const def = row ? definitionsOf(svc, row.name).find((d) => d.handle === wanted) : undefined;
    return row && def ? { target: { kind: "symbol", name: row.name, defs: [def] }, candidates: [] } : { candidates: [] };
  }
  if (known) return { target: { kind: "file", path: file }, candidates: [] };
  const defs = definitionsOf(svc, wanted);
  if (defs.length > 0) return { target: { kind: "symbol", name: wanted, defs }, candidates: [] };
  const ending = svc.db.query("SELECT path FROM files WHERE path LIKE ? ESCAPE '\\' ORDER BY path LIMIT ?").all(`%/${wanted.replace(/[%_\\]/g, "\\$&")}`, MAX_CANDIDATES + 1) as { path: string }[];
  if (ending.length === 1) return { target: { kind: "file", path: ending[0]!.path }, candidates: [] };
  return { candidates: ending.map((r) => r.path) };
}

function usersOf(look: Lookup, name: string, defs: readonly Def[]): User[] {
  const { links } = look;
  const own = new Set(defs.map((d) => d.path));
  const handles = new Set(defs.map((d) => d.handle));
  const defAt = new Set(defs.map((d) => links.at.get(d.path)).filter((i): i is number => i !== undefined));
  const otherAt = new Set(definitionsOf(look.svc, name).filter((d) => !own.has(d.path)).map((d) => links.at.get(d.path)));
  const lines = new Map<string, Set<number>>();
  const match = new Map<string, Match>();
  const add = (path: string, how: Match, at: readonly number[]) => {
    const defined = new Set(defs.filter((d) => d.path === path).map((d) => d.line));
    const kept = at.filter((l) => !defined.has(l));
    if (kept.length === 0) return;
    const set = lines.get(path) ?? new Set<number>();
    for (const l of kept) set.add(l);
    lines.set(path, set);
    if (!match.has(path)) match.set(path, how);
  };
  for (const r of referencesTo(look.svc, name)) {
    const src = links.at.get(r.path);
    if (src === undefined) continue;
    if (own.has(r.path) || links.uses[src]!.some((d) => defAt.has(d))) add(r.path, "import", lineNumbers(r.lines));
    else if (!otherAt.has(src) && !links.uses[src]!.some((d) => otherAt.has(d))) add(r.path, "name-only", lineNumbers(r.lines));
  }
  if (/^[\w$]+$/.test(name)) {
    const word = new RegExp(`(?<![\\w$])${name.replaceAll("$", "\\$")}(?![\\w$])`);
    for (const src of new Set([...defAt].flatMap((d) => [d, ...links.usedBy[d]!]))) {
      const path = links.paths[src]!;
      if (match.has(path)) continue;
      const text = look.lines(path);
      const imports = importBlock(text) ?? [0, 0];
      add(path, "named", text.flatMap((t, i) => (word.test(t) && !IMPORT_START.test(t) && (i + 1 < imports[0] || i + 1 > imports[1]) ? [i + 1] : [])));
    }
  }
  const order: Record<Match, number> = { import: 0, named: 1, "name-only": 2 };
  return [...lines]
    .map(([path, set]) => {
      const at = [...set].sort((a, b) => a - b);
      const symbols = [...new Set(at.map((l) => look.symbolAt(path, l)).filter((h): h is string => h !== null && !handles.has(h)))];
      return { path, lines: at, symbols, match: match.get(path)! };
    })
    .sort((a, b) => order[a.match] - order[b.match] || b.lines.length - a.lines.length || (a.path < b.path ? -1 : 1));
}

function callable(look: Lookup, handle: string): { name: string; def: Def } | null {
  const plain = handle.replace(/\.(constructor|__init__)(~\d+)?$/, "");
  const row = look.svc.db.query(
    "SELECT nm.text AS name, n.handle, f.path, n.start_line AS line, n.end_line AS endLine FROM nodes n JOIN names nm ON nm.id = n.name_id JOIN files f ON f.id = n.file_id WHERE n.handle = ?",
  ).get(plain) as (Def & { name: string }) | null;
  return row ? { name: row.name, def: row } : null;
}

export function dependentsOf(svc: IndexService, target: GraphTarget): Dependents {
  const look = new Lookup(svc);
  const { links } = look;
  const notes: string[] = [];
  const second = new Map<string, string>();
  const home = new Set(target.kind === "file" ? [target.path] : target.defs.map((d) => d.path));
  let users: User[];
  const importersOf = (path: string) => (links.usedBy[links.at.get(path) ?? -1] ?? []).map((i) => links.paths[i]!);
  if (target.kind === "file") {
    users = importersOf(target.path).map((path) => ({ path, lines: [], symbols: [], match: "import" as const }));
    for (const u of users) if (!isTestPath(u.path)) for (const p of importersOf(u.path)) if (!second.has(p)) second.set(p, u.path);
    const unsure = links.unsureUsedBy[links.at.get(target.path) ?? -1]?.length ?? 0;
    if (unsure > 0) notes.push(`${unsure} more file${unsure === 1 ? " imports" : "s import"} a file of this name, but there are several, so which one is unclear`);
  } else {
    users = usersOf(look, target.name, target.defs);
    let looked = 0;
    let skipped = 0;
    for (const u of users) {
      if (u.match === "name-only" || isTestPath(u.path)) continue;
      if (u.symbols.length === 0) for (const p of importersOf(u.path)) if (!second.has(p)) second.set(p, u.path);
      for (const h of u.symbols) {
        if (looked >= MAX_SECOND_SYMBOLS) {
          skipped++;
          continue;
        }
        looked++;
        const c = callable(look, h);
        if (c) for (const v of usersOf(look, c.name, [c.def])) if (v.match !== "name-only" && v.path !== u.path && !second.has(v.path)) second.set(v.path, h);
      }
    }
    if (skipped > 0) notes.push(`second level is not complete: ${skipped} more direct users were not followed`);
  }
  if (look.readsCut) notes.push(`only the first ${MAX_FILES_READ} importing files were checked for uses that are not calls`);
  const directPaths = new Set(users.map((u) => u.path));
  const indirect = [...second].filter(([p]) => !directPaths.has(p) && !home.has(p)).map(([path, via]) => ({ path, via }));
  const missing = partial(svc).trim();
  if (missing) notes.push(missing);
  return {
    title: target.kind === "file" ? target.path : target.defs.length === 1 ? target.defs[0]!.handle : `${target.name} (${target.defs.length} definitions)`,
    direct: users.filter((u) => !isTestPath(u.path)),
    second: indirect.filter((s) => !isTestPath(s.path)),
    tests: [...users.filter((u) => isTestPath(u.path)).map((u) => ({ path: u.path, match: u.match })), ...indirect.filter((s) => isTestPath(s.path)).map((s) => ({ ...s, match: "import" as const }))],
    notes,
  };
}

const MATCH_NOTE: Record<Match, string> = { import: "", named: " (named, not called)", "name-only": " (name match only)" };

export function renderDependents(d: Dependents, caps = { direct: 20, second: 15, tests: 10 }): string {
  const files = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
  const out = [`${d.title}: used directly by ${files(d.direct.length)}, through them by ${d.second.length} more, tests: ${d.tests.length}`];
  const list = <T>(items: readonly T[], cap: number, what: string, line: (t: T) => string) => {
    out.push(...items.slice(0, cap).map(line));
    if (items.length > cap) out.push(`(+${items.length - cap} more ${what})`);
  };
  list(d.direct, caps.direct, "direct", (u) => {
    const syms = u.symbols.slice(0, 3).map((s) => s.slice(s.indexOf("#") + 1)).join(", ");
    return `direct ${u.path}${u.lines.length > 0 ? ` ${lineList(u.lines)}` : ""}${syms ? ` in ${syms}` : ""}${u.symbols.length > 3 ? ", …" : ""}${MATCH_NOTE[u.match]}`;
  });
  list(d.second, caps.second, "second level", (s) => `second ${s.path} through ${s.via}`);
  list(d.tests, caps.tests, "tests", (t) => `test ${t.path}${t.via ? ` through ${t.via}` : ""}${MATCH_NOTE[t.match]}`);
  return [...out, ...d.notes].join("\n");
}

export async function dependentsView(svc: IndexService, text: string): Promise<string> {
  const { target, candidates } = await resolveGraphTarget(svc, text);
  if (!target) {
    if (candidates.length === 0) return `no indexed file or symbol "${text}"; find_symbol searches by name`;
    return `several files end in "${text}": ${candidates.slice(0, MAX_CANDIDATES).join(", ")}${candidates.length > MAX_CANDIDATES ? ", …" : ""}`;
  }
  if (target.kind === "symbol" && target.defs.length > MAX_DEFS) return `${await manyDefinitionsView(svc, target.name)}\nPass one handle (path#Name) to see what depends on it.`;
  return renderDependents(dependentsOf(svc, target));
}
