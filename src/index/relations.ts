import { fileStem } from "./extract.ts";
import type { IndexService } from "./service.ts";

const TEST_PATH = /(^|\/)(tests?|__tests__|specs?|tests-node)\/|\.(test|spec|nodetest)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.py$/i;
export const MAX_DEFS = 6;
const MAX_LINES_SHOWN = 6;

export function isTestPath(path: string): boolean {
  return TEST_PATH.test(path);
}

export interface Def {
  handle: string;
  path: string;
  line: number;
  endLine: number;
}

export interface Usage {
  path: string;
  lines: number[];
  symbols: string[];
  byName: boolean;
}

export interface Usages {
  name: string;
  defs: Def[];
  callers: Usage[];
  tests: Usage[];
}

export function lineNumbers(blob: Uint8Array): number[] {
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const out: number[] = [];
  for (let i = 0; i + 4 <= blob.byteLength; i += 4) out.push(view.getUint32(i, true));
  return [...new Set(out)].sort((a, b) => a - b);
}

async function ready(svc: IndexService): Promise<void> {
  if (svc.dirty) await svc.refresh();
}

export function definitionsOf(svc: IndexService, name: string): Def[] {
  return svc.db
    .query(
      `SELECT n.handle, f.path, n.start_line AS line, n.end_line AS endLine FROM nodes n JOIN names nm ON nm.id = n.name_id JOIN files f ON f.id = n.file_id
       WHERE nm.text = ? AND n.local = 0 AND f.stale = 0 ORDER BY f.path, n.start_line`,
    )
    .all(name) as Def[];
}

export function referencesTo(svc: IndexService, name: string): { id: number; path: string; lines: Uint8Array }[] {
  return svc.db
    .query(
      `SELECT f.id, f.path, r.lines FROM refs r JOIN names nm ON nm.id = r.name_id JOIN files f ON f.id = r.file_id
       WHERE nm.text = ? AND f.stale = 0 ORDER BY f.path`,
    )
    .all(name) as { id: number; path: string; lines: Uint8Array }[];
}

export async function usagesOf(svc: IndexService, name: string): Promise<Usages | null> {
  await ready(svc);
  const defs = definitionsOf(svc, name);
  if (defs.length === 0 || defs.length > MAX_DEFS) return null;
  return usagesFrom(svc, name, defs, referencesTo(svc, name));
}

function usagesFrom(svc: IndexService, name: string, defs: Def[], rows: { id: number; path: string; lines: Uint8Array }[]): Usages {
  const defFiles = new Set(defs.map((d) => d.path));
  const defStems = new Set(defs.map((d) => fileStem(d.path)));
  const imports = svc.db.query("SELECT stem FROM file_imports WHERE file_id = ?");
  const enclosing = svc.db.query(
    `SELECT n.handle FROM nodes n JOIN files f ON f.id = n.file_id WHERE f.path = ? AND n.local = 0 AND n.start_line <= ? AND n.end_line >= ? ORDER BY n.end_line - n.start_line LIMIT 1`,
  );
  const byPath = new Map<string, Usage>();
  for (const r of rows) {
    const defLines = new Set(defs.filter((d) => d.path === r.path).map((d) => d.line));
    const lines = lineNumbers(r.lines).filter((l) => !defLines.has(l));
    if (lines.length === 0) continue;
    const stems = new Set((imports.all(r.id) as { stem: string }[]).map((s) => s.stem));
    const byName = !defFiles.has(r.path) && ![...defStems].some((s) => stems.has(s));
    const own = new Set(defs.map((d) => d.handle));
    const symbols = [...new Set(lines.map((l) => (enclosing.get(r.path, l, l) as { handle: string } | null)?.handle).filter((h): h is string => !!h && !own.has(h)))];
    const prev = byPath.get(r.path);
    if (prev) prev.lines = [...new Set([...prev.lines, ...lines])].sort((a, b) => a - b);
    else byPath.set(r.path, { path: r.path, lines, symbols, byName });
  }
  const all = [...byPath.values()].sort((a, b) => Number(a.byName) - Number(b.byName) || b.lines.length - a.lines.length || (a.path < b.path ? -1 : 1));
  return { name, defs, callers: all.filter((u) => !isTestPath(u.path)), tests: all.filter((u) => isTestPath(u.path)) };
}

export function lineList(lines: readonly number[]): string {
  const shown = lines.slice(0, MAX_LINES_SHOWN).join(",");
  return lines.length > MAX_LINES_SHOWN ? `L${shown} (+${lines.length - MAX_LINES_SHOWN})` : `L${shown}`;
}

function usageLine(tag: string, u: Usage): string {
  const syms = u.symbols.length > 0 ? ` in ${u.symbols.slice(0, 3).map((s) => s.split("#")[1]).join(", ")}${u.symbols.length > 3 ? ", …" : ""}` : "";
  return `${tag} ${u.path} ${lineList(u.lines)}${syms}${u.byName ? " (name match only)" : ""}`;
}

export function renderUsages(u: Usages, caps = { files: 10, tests: 5 }): string {
  const head = `${u.name}: ${u.defs.length} definition${u.defs.length === 1 ? "" : "s"}, used in ${u.callers.length} file${u.callers.length === 1 ? "" : "s"} and ${u.tests.length} test file${u.tests.length === 1 ? "" : "s"}`;
  const out = [head, ...u.defs.map((d) => `def ${d.handle} L${d.line}-${d.endLine}`)];
  out.push(...u.callers.slice(0, caps.files).map((c) => usageLine("use", c)));
  if (u.callers.length > caps.files) out.push(`(+${u.callers.length - caps.files} more files)`);
  out.push(...u.tests.slice(0, caps.tests).map((t) => usageLine("test", t)));
  if (u.tests.length > caps.tests) out.push(`(+${u.tests.length - caps.tests} more test files)`);
  return out.join("\n");
}

const RANGE_KINDS = ["function", "method", "class", "interface", "constant", "type", "enum", "constructor"];
const MAX_RANGE_LOOKUPS = 6;

export async function rangeRelations(svc: IndexService, path: string, from: number, to: number): Promise<string[]> {
  await ready(svc);
  const names = svc.db
    .query(
      `SELECT nm.text AS name FROM nodes n JOIN names nm ON nm.id = n.name_id JOIN files f ON f.id = n.file_id
       WHERE f.path = ? AND n.local = 0 AND f.stale = 0 AND n.start_line >= ? AND n.start_line <= ?
         AND n.kind IN (${RANGE_KINDS.map(() => "?").join(", ")}) AND length(nm.text) >= 3
       GROUP BY nm.text ORDER BY MIN(n.start_line)`,
    )
    .all(path, from, to, ...RANGE_KINDS) as { name: string }[];
  const users = new Set<string>();
  const tests = new Set<string>();
  for (const n of names.slice(0, MAX_RANGE_LOOKUPS)) {
    const u = await usagesOf(svc, n.name);
    if (!u) continue;
    for (const c of u.callers) if (!c.byName && c.path !== path) for (const s of c.symbols.length > 0 ? c.symbols : [c.path]) users.add(s);
    for (const t of u.tests) if (!t.byName) tests.add(t.path);
  }
  const cap = (s: Set<string>, n: number) => [...s].slice(0, n).join(", ") + (s.size > n ? ` (+${s.size - n})` : "");
  const out: string[] = [];
  if (users.size > 0) out.push(`used by: ${cap(users, 6)}`);
  if (tests.size > 0) out.push(`tests: ${cap(tests, 4)}`);
  const skipped = names.slice(MAX_RANGE_LOOKUPS).map((n) => n.name);
  if (skipped.length > 0) out.push(`not looked up: ${cap(new Set(skipped), 6)}`);
  return out;
}
