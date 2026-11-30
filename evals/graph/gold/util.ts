import { execFileSync } from "node:child_process";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join, relative, sep } from "node:path";

export function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq >= 0) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[key] = next;
      i++;
    } else {
      out[key] = "true";
    }
  }
  return out;
}

export function need(args: Record<string, string>, key: string): string {
  const v = args[key];
  if (v === undefined || v.length === 0) throw new Error(`missing required flag --${key}`);
  return v;
}

export function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffled<T>(items: T[], rand: () => number): T[] {
  const a = items.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const t = a[i]!;
    a[i] = a[j]!;
    a[j] = t;
  }
  return a;
}

export function toRel(root: string, abs: string): string {
  return relative(root, abs).split(sep).join("/");
}

export function uriToRel(root: string, uri: string): string | null {
  const abs = fileURLToPath(uri).replace(/\\/g, "/");
  const r = root.replace(/\\/g, "/").replace(/\/+$/, "");
  if (abs.toLowerCase() === r.toLowerCase()) return "";
  if (abs.toLowerCase().startsWith(`${r.toLowerCase()}/`)) return abs.slice(r.length + 1);
  return null;
}

export function rootUriOf(root: string): string {
  return pathToFileURL(root).href;
}

export function cleanEnv(): Record<string, string | undefined> {
  const keep = ["PATH", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE"];
  const out: Record<string, string | undefined> = {};
  for (const k of keep) {
    const v = process.env[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export function gitLsFiles(root: string, patterns: string[]): string[] {
  const raw = execFileSync("git", ["-C", root, "ls-files", "--", ...patterns], { encoding: "utf8" });
  return raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
}

function hasLongFirstChunk(root: string, rel: string, size: number): boolean {
  if (size <= 100_000) return false;
  const fd = openSync(join(root, rel.split("/").join(sep)), "r");
  try {
    const buf = Buffer.alloc(Math.min(65536, size));
    const n = readSync(fd, buf, 0, buf.length, 0);
    let nl = 0;
    for (let i = 0; i < n; i++) if (buf[i] === 10) nl++;
    return nl < 10;
  } finally {
    closeSync(fd);
  }
}

export function excludedFromGold(root: string, rel: string, allowDts: boolean): boolean {
  const parts = rel.split("/");
  if (parts.includes("node_modules") || parts.includes("dist") || parts.includes("build")) return true;
  if (!allowDts && rel.endsWith(".d.ts")) return true;
  let size = 0;
  try {
    size = statSync(join(root, rel.split("/").join(sep))).size;
  } catch {
    return true;
  }
  if (size > 512 * 1024) return true;
  const base = parts[parts.length - 1]!;
  if (base.includes(".min.")) return true;
  if (hasLongFirstChunk(root, rel, size)) return true;
  return false;
}

export function listGoldFiles(root: string, exts: string[], patterns: string[], allowDts: boolean): string[] {
  return gitLsFiles(root, patterns)
    .filter((f) => exts.some((e) => f.endsWith(e)))
    .filter((f) => !excludedFromGold(root, f, allowDts));
}
