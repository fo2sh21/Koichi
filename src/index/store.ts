import type { SqlDb } from "../core/sqlite.ts";
import { type Extraction, handles } from "./extract.ts";

export interface FileRow {
  id: number;
  path: string;
  size: number;
  mtime_ms: number;
  hash: string;
  parse_errors: number;
  stale: number;
}

export function inTransaction<T>(db: SqlDb, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function splitIdentifier(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((p) => p !== "")
    .map((p) => p.toLowerCase())
    .join(" ");
}

export function packLines(lines: number[]): Uint8Array {
  const buf = new Uint8Array(lines.length * 4);
  const view = new DataView(buf.buffer);
  lines.forEach((l, i) => view.setUint32(i * 4, l, true));
  return buf;
}

export function unpackLines(blob: Uint8Array): number[] {
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const out: number[] = [];
  for (let i = 0; i + 4 <= blob.byteLength; i += 4) out.push(view.getUint32(i, true));
  return out;
}

export function fileRows(db: SqlDb): Map<string, FileRow> {
  const rows = db.query("SELECT id, path, size, mtime_ms, hash, parse_errors, stale FROM files").all() as FileRow[];
  return new Map(rows.map((r) => [r.path, r]));
}

function nameId(db: SqlDb, text: string): number {
  db.query("INSERT OR IGNORE INTO names(text) VALUES (?)").run(text);
  return (db.query("SELECT id FROM names WHERE text = ?").get(text) as { id: number }).id;
}

export function clearFile(db: SqlDb, fileId: number): void {
  db.query("DELETE FROM nodes_fts WHERE rowid IN (SELECT id FROM nodes WHERE file_id = ?)").run(fileId);
  db.query("DELETE FROM nodes WHERE file_id = ?").run(fileId);
  db.query("DELETE FROM refs WHERE file_id = ?").run(fileId);
  db.query("DELETE FROM file_imports WHERE file_id = ?").run(fileId);
}

export function removeFile(db: SqlDb, fileId: number): void {
  clearFile(db, fileId);
  db.query("DELETE FROM files WHERE id = ?").run(fileId);
}

export interface FileFacts {
  rel: string;
  lang: string;
  size: number;
  mtimeMs: number;
  hash: string;
}

export function flagParseErrors(db: SqlDb, fileId: number, parseErrors: number, f: FileFacts): void {
  db.query("UPDATE files SET parse_errors = ?, stale = 1, size = ?, mtime_ms = ? WHERE id = ?").run(parseErrors, f.size, f.mtimeMs, fileId);
}

export function writeFile(db: SqlDb, f: FileFacts, x: Extraction, gen: number): number {
  const prior = db.query("SELECT id FROM files WHERE path = ?").get(f.rel) as { id: number } | null;
  let fileId: number;
  if (prior) {
    fileId = prior.id;
    clearFile(db, fileId);
    db.query("UPDATE files SET lang = ?, size = ?, mtime_ms = ?, hash = ?, parse_errors = ?, stale = 0, gen = ? WHERE id = ?").run(f.lang, f.size, f.mtimeMs, f.hash, x.parseErrors, gen, fileId);
  } else {
    const r = db.query("INSERT INTO files(path, lang, size, mtime_ms, hash, parse_errors, stale, gen) VALUES (?, ?, ?, ?, ?, ?, 0, ?)").run(f.rel, f.lang, f.size, f.mtimeMs, f.hash, x.parseErrors, gen);
    fileId = Number(r.lastInsertRowid);
  }
  const hs = handles(f.rel, x.defs);
  const ids: number[] = [];
  const insNode = db.query("INSERT INTO nodes(file_id, name_id, kind, handle, parent_id, start_line, end_line, local, start_off, end_off) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const insFts = db.query("INSERT INTO nodes_fts(rowid, name, split, path) VALUES (?, ?, ?, ?)");
  x.defs.forEach((d, i) => {
    const parent = d.parent === null ? null : ids[d.parent]!;
    const r = insNode.run(fileId, nameId(db, d.name), d.kind, hs[i]!, parent, d.line, d.endLine, d.local ? 1 : 0, d.start, d.end);
    const id = Number(r.lastInsertRowid);
    ids.push(id);
    if (!d.local) insFts.run(id, d.name, splitIdentifier(d.name), f.rel);
  });
  const grouped = new Map<string, { name: string; kind: string; lines: number[] }>();
  for (const ref of x.refs) {
    const k = `${ref.name}\n${ref.kind}`;
    const g = grouped.get(k) ?? { name: ref.name, kind: ref.kind, lines: [] };
    g.lines.push(ref.line);
    grouped.set(k, g);
  }
  const insRef = db.query("INSERT INTO refs(name_id, file_id, kind, lines) VALUES (?, ?, ?, ?)");
  for (const g of grouped.values()) insRef.run(nameId(db, g.name), fileId, g.kind, packLines(g.lines));
  const insImp = db.query("INSERT OR IGNORE INTO file_imports(file_id, stem) VALUES (?, ?)");
  for (const stem of x.imports) insImp.run(fileId, stem);
  return fileId;
}

export function applyExtraction(db: SqlDb, prior: FileRow | undefined, f: FileFacts, x: Extraction, gen: number): "indexed" | "flagged" {
  if (x.parseErrors > 0 && prior && (prior.parse_errors === 0 || prior.stale === 1)) {
    flagParseErrors(db, prior.id, x.parseErrors, f);
    return "flagged";
  }
  writeFile(db, f, x, gen);
  return "indexed";
}
