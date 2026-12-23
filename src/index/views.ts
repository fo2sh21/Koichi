import { cachedRank } from "./graph-cache.ts";
import { indexReader } from "./listing.ts";
import { searchSymbols } from "./search.ts";
import type { IndexService } from "./service.ts";

interface NodeRow {
  id: number;
  handle: string;
  name: string;
  kind: string;
  parent_id: number | null;
  line: number;
  endLine: number;
  local: number;
  path: string;
  stale: number;
  parse_errors: number;
}

const BODY_KINDS = new Set(["function", "method", "constructor"]);
const CONTAINER_KINDS = new Set(["class", "interface", "enum", "module", "namespace"]);
const MAX_SYMBOL_LINES = 400;
const NODE_COLS = "n.id, n.handle, nm.text AS name, n.kind, n.parent_id, n.start_line AS line, n.end_line AS endLine, n.local, f.path, f.stale, f.parse_errors";
const NODE_FROM = "FROM nodes n JOIN names nm ON nm.id = n.name_id JOIN files f ON f.id = n.file_id";

async function ready(svc: IndexService, paths: readonly string[] = []): Promise<void> {
  if (svc.dirty) await svc.refresh();
  if (paths.length > 0) await svc.verify(paths);
}

export function partial(svc: IndexService): string {
  const s = svc.lastFull;
  return s && s.refused > 0 ? `\n(indexed ${s.listed - s.refused} / ${s.listed} files)` : "";
}

export function fileText(svc: IndexService, rel: string): string | null {
  const r = indexReader(svc.root, { stateDir: svc.stateDir })(rel);
  return r.ok ? r.text : null;
}

function signature(lines: readonly string[], line: number): string {
  const s = (lines[line - 1] ?? "").trim().replace(/\s*\{\s*$/, "");
  return s.length > 120 ? `${s.slice(0, 117)}...` : s;
}

function nodesOf(svc: IndexService, path: string): NodeRow[] {
  return svc.db.query(`SELECT ${NODE_COLS} ${NODE_FROM} WHERE f.path = ? ORDER BY n.start_off`).all(path) as NodeRow[];
}

function nodeByHandle(svc: IndexService, handle: string): NodeRow | null {
  return svc.db.query(`SELECT ${NODE_COLS} ${NODE_FROM} WHERE n.handle = ?`).get(handle) as NodeRow | null;
}

export async function findSymbolView(svc: IndexService, query: string, kind?: string, limit = 15): Promise<string> {
  await ready(svc);
  const known = kind === undefined || svc.db.query("SELECT 1 FROM nodes WHERE local = 0 AND kind = ? LIMIT 1").get(kind) !== null;
  const note = known ? "" : `kind "${kind}" is not in this index (kinds: ${kindsOf(svc).join(", ")}); searched every kind\n`;
  const hits = searchSymbols(svc.db, query, { kind: known ? kind : undefined, limit, rank: cachedRank(svc) });
  if (hits.length === 0) return `${note}no symbol matches "${query}"${kind && known ? ` with kind ${kind}` : ""}${partial(svc)}`;
  await svc.verify([...new Set(hits.map((h) => h.path))]);
  const texts = new Map<string, string[]>();
  const out = hits.map((h) => {
    if (!texts.has(h.path)) texts.set(h.path, (fileText(svc, h.path) ?? "").split("\n"));
    return `${h.handle}  ${h.kind}  L${h.line}-${h.endLine}  ${signature(texts.get(h.path)!, h.line)}`;
  });
  return note + out.join("\n") + partial(svc);
}

function kindsOf(svc: IndexService): string[] {
  return (svc.db.query("SELECT DISTINCT kind FROM nodes WHERE local = 0 ORDER BY kind").all() as { kind: string }[]).map((r) => r.kind);
}

export const IMPORT_START = /^\s*(import\b|from\s+\S+\s+import\b|export\s+(\*|\{[^}]*\}?|type\s+\{)[^;]*\bfrom\b|(const|let|var)\s+\S+\s*=\s*require\()/;
const SKIPPABLE = /^\s*($|\/\/|#|\/\*|\*)/;

export function importBlock(lines: readonly string[]): [number, number] | null {
  let first = 0;
  let last = 0;
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (depth === 0 && !IMPORT_START.test(l)) {
      if (SKIPPABLE.test(l) || /^\s*["']use \w+["'];?\s*$/.test(l)) continue;
      break;
    }
    if (first === 0) first = i + 1;
    depth += (l.match(/[({[]/g)?.length ?? 0) - (l.match(/[)}\]]/g)?.length ?? 0);
    if (depth <= 0) {
      depth = 0;
      last = i + 1;
    }
  }
  return first > 0 && last - first >= 2 ? [first, last] : null;
}

function elide(lines: readonly string[], nodes: readonly NodeRow[], from: number, to: number, depth: number): string[] {
  const cut = new Map<number, number>();
  const imports = from === 1 ? importBlock(lines) : null;
  if (imports) cut.set(imports[0], -imports[1]);
  let coveredTo = imports?.[1] ?? 0;
  for (const n of nodes) {
    if (n.local || n.line < from || n.endLine > to || n.line <= coveredTo) continue;
    const body = BODY_KINDS.has(n.kind) || (depth <= 0 && CONTAINER_KINDS.has(n.kind) && n.line > from);
    if (body && n.endLine - n.line >= 3) {
      cut.set(n.line + 1, n.endLine - 1);
      coveredTo = n.endLine - 1;
    }
  }
  const out: string[] = [];
  for (let l = from; l <= to; l++) {
    const end = cut.get(l);
    if (end === undefined) {
      out.push(lines[l - 1] ?? "");
      continue;
    }
    if (end < 0) {
      out.push(`⋯ L${l}-${-end} imports (${-end - l + 1} lines)`);
      l = -end;
      continue;
    }
    const indent = /^\s*/.exec(lines[l - 1] ?? "")![0];
    out.push(`${indent}⋯ L${l}-${end} (${end - l + 1} lines)`);
    l = end;
  }
  return out;
}

function symbolList(nodes: readonly NodeRow[], lines: readonly string[]): string[] {
  return nodes.filter((n) => !n.local).map((n) => `${n.handle}  ${n.kind}  L${n.line}-${n.endLine}  ${signature(lines, n.line)}`);
}

export async function outlineView(svc: IndexService, target: string, depth = 1): Promise<string> {
  const hash = target.indexOf("#");
  const path = (hash >= 0 ? target.slice(0, hash) : target).replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
  await ready(svc);
  const isFile = svc.db.query("SELECT 1 FROM files WHERE path = ?").get(path) !== null;
  if (!isFile && hash < 0) return dirOutline(svc, path);
  await ready(svc, [path]);
  const text = fileText(svc, path);
  const nodes = nodesOf(svc, path);
  if (text === null) return `not indexed: ${path}`;
  const lines = text.split("\n");
  const stale = nodes.length > 0 && (nodes[0]!.stale === 1 || nodes[0]!.parse_errors > 0);
  if (hash >= 0) {
    const n = nodeByHandle(svc, target);
    if (!n) return `no symbol ${target}; try find_symbol`;
    if (stale) return [`${path} has parse errors; symbols from the last good parse:`, ...symbolList(nodes.filter((x) => x.parent_id === n.id || x.id === n.id), lines)].join("\n");
    return [`${n.handle}  ${n.kind}  L${n.line}-${n.endLine}`, ...elide(lines, nodes, n.line, n.endLine, depth)].join("\n");
  }
  if (stale) return [`${path} has parse errors; symbols from the last good parse:`, ...symbolList(nodes, lines)].join("\n");
  return [`${path}  ${lines.length} lines`, ...elide(lines, nodes, 1, lines.length, depth)].join("\n");
}

function dirOutline(svc: IndexService, dir: string): string {
  const prefix = dir === "" || dir === "." ? "" : `${dir}/`;
  const files = svc.db.query("SELECT id, path FROM files WHERE path LIKE ? ESCAPE '\\' ORDER BY path").all(`${prefix.replace(/[%_\\]/g, "\\$&")}%`) as { id: number; path: string }[];
  if (files.length === 0) return `nothing indexed under ${dir || "."}`;
  const rows: string[] = [];
  const subdirs = new Map<string, number>();
  for (const f of files) {
    const rest = f.path.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash >= 0) {
      const d = rest.slice(0, slash);
      subdirs.set(d, (subdirs.get(d) ?? 0) + 1);
      continue;
    }
    const tops = (svc.db.query("SELECT nm.text AS name FROM nodes n JOIN names nm ON nm.id = n.name_id WHERE n.file_id = ? AND n.parent_id IS NULL AND n.local = 0 ORDER BY n.start_off").all(f.id) as { name: string }[]).map((r) => r.name).filter((n, i, a) => a.indexOf(n) === i);
    rows.push(`${rest}: ${tops.slice(0, 8).join(", ")}${tops.length > 8 ? `, +${tops.length - 8}` : ""}`);
  }
  for (const [d, n] of [...subdirs].sort()) rows.unshift(`${d}/  (${n} files)`);
  return [`${prefix || "./"}`, ...rows.map((r) => `  ${r}`)].join("\n");
}

export async function readSymbolView(svc: IndexService, handle: string): Promise<string> {
  const path = handle.split("#")[0]!;
  await ready(svc, [path]);
  const n = nodeByHandle(svc, handle);
  if (!n) return `no symbol ${handle}; try find_symbol or outline ${path}`;
  const text = fileText(svc, n.path);
  if (text === null) return `cannot read ${n.path}`;
  if (n.stale === 1) return `${n.path} has parse errors since it was indexed; read it with read_file`;
  const lines = text.split("\n").slice(n.line - 1, n.endLine);
  const shown = lines.length > MAX_SYMBOL_LINES ? lines.slice(0, MAX_SYMBOL_LINES) : lines;
  const more = lines.length > shown.length ? `\n⋯ ${lines.length - shown.length} more lines; read_file ${n.path} with a line range` : "";
  return `${n.handle}  ${n.kind}  L${n.line}-${n.endLine}\n${shown.join("\n")}${more}`;
}

export async function repoMapView(svc: IndexService, focus: readonly string[] = [], budget = 1500): Promise<string> {
  await ready(svc);
  const ids = focus
    .map((f) => f.split("#")[0]!.replaceAll("\\", "/"))
    .map((p) => (svc.db.query("SELECT id FROM files WHERE path = ?").get(p) as { id: number } | null)?.id)
    .filter((x): x is number => x !== undefined);
  const rank = cachedRank(svc, ids);
  const files = svc.db.query("SELECT id, path FROM files").all() as { id: number; path: string }[];
  files.sort((a, b) => (rank.get(b.id) ?? 0) - (rank.get(a.id) ?? 0) || (a.path < b.path ? -1 : 1));
  const maxChars = budget * 4;
  const byDir = new Map<string, string[]>();
  let used = 0;
  let shown = 0;
  for (const f of files) {
    const tops = (svc.db.query("SELECT nm.text AS name FROM nodes n JOIN names nm ON nm.id = n.name_id WHERE n.file_id = ? AND n.parent_id IS NULL AND n.local = 0 ORDER BY n.start_off").all(f.id) as { name: string }[]).map((r) => r.name).filter((n, i, a) => a.indexOf(n) === i);
    const slash = f.path.lastIndexOf("/");
    const dir = slash >= 0 ? f.path.slice(0, slash + 1) : "./";
    const line = `  ${f.path.slice(slash + 1)}: ${tops.slice(0, 6).join(", ")}${tops.length > 6 ? `, +${tops.length - 6}` : ""}`;
    const cost = line.length + 1 + (byDir.has(dir) ? 0 : dir.length + 1);
    if (used + cost > maxChars) break;
    used += cost;
    shown++;
    byDir.set(dir, [...(byDir.get(dir) ?? []), line]);
  }
  const out: string[] = [];
  for (const dir of [...byDir.keys()].sort()) out.push(dir, ...byDir.get(dir)!);
  if (shown < files.length) out.push(`⋯ +${files.length - shown} more files (outline a directory to see them)`);
  return out.join("\n") + partial(svc);
}

export async function symbolsAt(svc: IndexService, hits: readonly { path: string; line: number }[]): Promise<(string | null)[]> {
  await ready(svc);
  const q = svc.db.query(`SELECT n.handle FROM nodes n JOIN files f ON f.id = n.file_id WHERE f.path = ? AND n.local = 0 AND f.stale = 0 AND n.start_line <= ? AND n.end_line >= ? ORDER BY n.end_line - n.start_line LIMIT 1`);
  return hits.map((h) => (q.get(h.path, h.line, h.line) as { handle: string } | null)?.handle ?? null);
}

export async function symbolsInRange(svc: IndexService, path: string, from: number, to: number, max = 8): Promise<string[]> {
  await ready(svc);
  const rows = svc.db
    .query(`SELECT n.handle FROM nodes n JOIN files f ON f.id = n.file_id WHERE f.path = ? AND n.local = 0 AND f.stale = 0 AND n.start_line <= ? AND n.end_line >= ? ORDER BY n.start_line, n.end_line DESC LIMIT ?`)
    .all(path, to, from, max) as { handle: string }[];
  return rows.map((r) => r.handle);
}
