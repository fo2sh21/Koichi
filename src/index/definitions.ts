import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileStem } from "./extract.ts";
import { isTestPath } from "./relations.ts";
import type { IndexService } from "./service.ts";

const KINDS = new Set(["function", "fn", "method", "class", "interface", "type", "enum", "constant", "variable"]);
const IDENT = /[A-Za-z_$][\w$]{2,}/g;
const BARE = /(?<![\w$.])[A-Za-z_$][\w$]{2,}/g;
const STRING = /(["'`])(?:\\.|(?!\1).)*\1/g;
const COMMENT = /(^|\s)(#|\/\/|\/\*).*$|^\s*\*.*$/;
const CALL = /(?<![\w$.])([A-Za-z_$][\w$]{2,})\s*\(/g;
const DOC_FENCE = /"""|'''/;
const IMPORT_LINE = /^\s*(import|from|export\s+.*\bfrom)\b|\brequire\(/;
const MAX_SCAN = 80;
const SIG_CAP = 140;

export interface RangeDef {
  name: string;
  handle: string;
  path: string;
  line: number;
  endLine: number;
  sig: string;
  via: "file" | "import" | "name";
}

interface Cand {
  handle: string;
  path: string;
  line: number;
  endLine: number;
  kind: string;
}

function readLines(root: string, path: string, cache: Map<string, string[]>): string[] {
  let lines = cache.get(path);
  if (!lines) {
    try {
      lines = readFileSync(join(root, path), "utf8").split(/\r?\n/);
    } catch {
      lines = [];
    }
    cache.set(path, lines);
  }
  return lines;
}

function codeOnly(lines: readonly string[]): string {
  const out: string[] = [];
  let doc = false;
  for (const raw of lines) {
    const fences = raw.split(DOC_FENCE).length - 1;
    if (doc || fences > 0) {
      if (fences % 2 === 1) doc = !doc;
      continue;
    }
    out.push(raw.replace(STRING, " ").replace(COMMENT, ""));
  }
  return out.join("\n");
}

function signature(lines: readonly string[], c: Cand): string {
  for (let l = c.line; l <= Math.min(c.endLine, c.line + 5); l++) {
    const t = (lines[l - 1] ?? "").trim();
    if (t === "" || t.startsWith("@")) continue;
    return t.length > SIG_CAP ? `${t.slice(0, SIG_CAP)}…` : t;
  }
  return "";
}

function ownerOf(c: Cand): string {
  return c.handle.slice(c.handle.indexOf("#") + 1).split(".")[0]!;
}

function pick(all: Cand[], path: string, words: Set<string>, near: Set<string>, bare: boolean, called: boolean): { c: Cand; via: RangeDef["via"] } | null {
  const cands = all.filter((c) => c.kind !== "method" || near.has(ownerOf(c)));
  const own = cands.filter((c) => c.path === path);
  if (own.length > 0) return own.length === 1 ? { c: own[0]!, via: "file" } : null;
  const imported = cands.filter((c) => words.has(fileStem(c.path)));
  if (imported.length > 0) return imported.length === 1 ? { c: imported[0]!, via: "import" } : null;
  if (!bare || !called) return null;
  const src = cands.filter((c) => !isTestPath(c.path));
  return src.length === 1 ? { c: src[0]!, via: "name" } : null;
}

export async function rangeDefinitions(svc: IndexService, path: string, from: number, to: number, cap = 8): Promise<RangeDef[]> {
  if (svc.dirty) await svc.refresh();
  const file = svc.db.query("SELECT id FROM files WHERE path = ? AND stale = 0").get(path) as { id: number } | null;
  if (!file) return [];
  const cache = new Map<string, string[]>();
  const text = readLines(svc.root, path, cache);
  const body = codeOnly(text.slice(from - 1, to));
  const near = new Set(body.match(IDENT) ?? []);
  const bare = new Set(body.match(BARE) ?? []);
  const called = new Set([...body.matchAll(CALL)].map((m) => m[1]!));
  const words = new Set(text.filter((l) => IMPORT_LINE.test(l)).join("\n").match(IDENT)?.map((w) => w.toLowerCase()) ?? []);
  for (const r of svc.db.query("SELECT stem FROM file_imports WHERE file_id = ?").all(file.id) as { stem: string }[]) words.add(r.stem);
  const defsOf = svc.db.query(
    `SELECT n.handle, f.path, n.start_line AS line, n.end_line AS endLine, n.kind FROM nodes n JOIN names nm ON nm.id = n.name_id JOIN files f ON f.id = n.file_id
     WHERE nm.text = ? AND n.local = 0 AND f.stale = 0`,
  );
  const out: RangeDef[] = [];
  for (const name of [...near].slice(0, MAX_SCAN)) {
    const cands = (defsOf.all(name) as Cand[]).filter((c) => KINDS.has(c.kind));
    if (cands.some((c) => c.path === path && c.line >= from && c.line <= to)) continue;
    const p = pick(cands, path, words, near, bare.has(name), called.has(name));
    if (!p) continue;
    const sig = signature(readLines(svc.root, p.c.path, cache), p.c);
    out.push({ name, handle: p.c.handle, path: p.c.path, line: p.c.line, endLine: p.c.endLine, sig, via: p.via });
  }
  return [...out.filter((d) => d.via !== "file"), ...out.filter((d) => d.via === "file")].slice(0, cap);
}

export function renderDefinition(d: RangeDef): string {
  return `${d.handle} L${d.line}-${d.endLine}${d.via === "name" ? " (name match only)" : ""}: ${d.sig}`;
}
