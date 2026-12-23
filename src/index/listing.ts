import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, type Dirent } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import { APP_DIR, LEGACY_APP_DIRS } from "../core/app-name.ts";
import { canonicalFloorChecker } from "../tools/path-policy.ts";
import { isIgnored, parseIgnore, type IgnoreLayer } from "./ignore.ts";

export const LANG_BY_EXT: Readonly<Record<string, string>> = {
  ".ts": "typescript", ".mts": "typescript", ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascript",
  ".py": "python", ".pyi": "python",
};

const OTHER_CODE: Readonly<Record<string, string>> = {
  ".go": "Go", ".rs": "Rust", ".java": "Java", ".kt": "Kotlin", ".kts": "Kotlin", ".scala": "Scala", ".swift": "Swift", ".dart": "Dart",
  ".c": "C", ".h": "C", ".cc": "C++", ".cpp": "C++", ".cxx": "C++", ".hpp": "C++", ".cs": "C#", ".fs": "F#", ".m": "Objective-C", ".mm": "Objective-C",
  ".rb": "Ruby", ".php": "PHP", ".lua": "Lua", ".pl": "Perl", ".r": "R", ".jl": "Julia", ".ex": "Elixir", ".exs": "Elixir", ".erl": "Erlang", ".hs": "Haskell",
  ".ml": "OCaml", ".clj": "Clojure", ".zig": "Zig", ".vue": "Vue", ".svelte": "Svelte", ".sql": "SQL", ".sh": "shell", ".ps1": "PowerShell",
};

export const MAX_FILE_BYTES = 1_000_000;
export const MAX_AVG_LINE = 300;
export const FLOOR_DIRS = new Set([".git", APP_DIR, ...LEGACY_APP_DIRS].map((d) => d.toLowerCase()));

export interface ListedFile {
  rel: string;
  lang: string;
  size: number;
  mtimeMs: number;
}

export interface Listing {
  files: ListedFile[];
  skipped: { ignored: number; floor: number; link: number; size: number };
  /** Files in languages the index cannot read, counted by language. */
  otherCode: Record<string, number>;
}

export interface ListOpts {
  stateDir: string;
  maxBytes?: number;
}

export function canonical(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function inside(child: string, root: string): boolean {
  const rel = relative(root, child);
  return rel !== "" && !rel.startsWith("..") && !rel.includes(`..${sep}`) && resolve(root, rel) === child;
}

export function langOf(rel: string): string | undefined {
  if (/\.min\.[cm]?js$/i.test(rel)) return undefined;
  return LANG_BY_EXT[extname(rel).toLowerCase()];
}

export function listIndexable(rootIn: string, opts: ListOpts): Listing {
  const root = canonical(rootIn);
  const maxBytes = opts.maxBytes ?? MAX_FILE_BYTES;
  const out: Listing = { files: [], skipped: { ignored: 0, floor: 0, link: 0, size: 0 }, otherCode: {} };
  const floor = canonicalFloorChecker(opts.stateDir, root);
  const rootLayers: IgnoreLayer[] = [];
  const exclude = join(root, ".git", "info", "exclude");
  if (existsSync(exclude)) rootLayers.push(parseIgnore("", readFileSync(exclude, "utf8")));
  const walk = (dirAbs: string, dirRel: string, layers: IgnoreLayer[]): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    const gi = entries.find((e) => e.name === ".gitignore" && e.isFile());
    const here = gi ? [...layers, parseIgnore(dirRel, readFileSync(join(dirAbs, ".gitignore"), "utf8"))] : layers;
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const abs = join(dirAbs, e.name);
      const rel = dirRel === "" ? e.name : `${dirRel}/${e.name}`;
      if (e.isSymbolicLink()) {
        out.skipped.link++;
        continue;
      }
      const isDir = e.isDirectory();
      if (!isDir && !e.isFile()) continue;
      if (FLOOR_DIRS.has(e.name.toLowerCase()) || floor(abs)) {
        out.skipped.floor++;
        continue;
      }
      if (isIgnored(here, rel, isDir)) {
        out.skipped.ignored++;
        continue;
      }
      if (isDir) {
        walk(abs, rel, here);
        continue;
      }
      const lang = langOf(rel);
      if (lang === undefined) {
        const other = OTHER_CODE[extname(rel).toLowerCase()];
        if (other !== undefined) out.otherCode[other] = (out.otherCode[other] ?? 0) + 1;
        continue;
      }
      let st;
      try {
        st = statSync(abs);
      } catch {
        continue;
      }
      if (st.size > maxBytes) {
        out.skipped.size++;
        continue;
      }
      out.files.push({ rel, lang, size: st.size, mtimeMs: st.mtimeMs });
    }
  };
  walk(root, "", rootLayers);
  return out;
}

export type ReadResult = { ok: true; text: string; size: number; mtimeMs: number } | { ok: false; reason: "missing" | "floor" | "outside" | "size" | "binary" | "minified" };

export function indexReader(rootIn: string, opts: ListOpts): (rel: string) => ReadResult {
  const root = canonical(rootIn);
  const floor = canonicalFloorChecker(opts.stateDir, root);
  return (rel) => readOne(root, rel, floor, opts.maxBytes ?? MAX_FILE_BYTES);
}

export function readIndexable(rootIn: string, rel: string, opts: ListOpts): ReadResult {
  return indexReader(rootIn, opts)(rel);
}

function readOne(root: string, rel: string, floor: (abs: string) => boolean, maxBytes: number): ReadResult {
  const abs = resolve(root, rel);
  if (!inside(abs, root)) return { ok: false, reason: "outside" };
  let fd: number;
  try {
    fd = openSync(abs, "r");
  } catch {
    return { ok: false, reason: "missing" };
  }
  try {
    const st = fstatSync(fd);
    let real: string;
    try {
      real = realpathSync(abs);
    } catch {
      return { ok: false, reason: "missing" };
    }
    if (!inside(real, root)) return { ok: false, reason: "outside" };
    const st2 = statSync(real);
    if (!st.isFile() || st.ino !== st2.ino || st.dev !== st2.dev) return { ok: false, reason: "outside" };
    const parts = relative(root, real).split(sep);
    if (parts.some((p) => FLOOR_DIRS.has(p.toLowerCase())) || floor(real)) return { ok: false, reason: "floor" };
    if (st.size > maxBytes) return { ok: false, reason: "size" };
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    const bytes = buf.subarray(0, off);
    if (bytes.subarray(0, 8192).includes(0)) return { ok: false, reason: "binary" };
    const text = bytes.toString("utf8");
    const lines = text.split("\n").length;
    if (text.length / lines > MAX_AVG_LINE) return { ok: false, reason: "minified" };
    return { ok: true, text, size: off, mtimeMs: st.mtimeMs };
  } finally {
    closeSync(fd);
  }
}
