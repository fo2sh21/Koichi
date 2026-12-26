import { z } from "zod";
import { openSync, readSync, closeSync, lstatSync, fstatSync } from "node:fs";
import {
  resolveInAllowedRoots,
  sanitizePathInput,
  isSecretPath,
  statRegular,
  deriveValidate,
  type ToolDef,
  type ResolvedTarget,
} from "./contracts.ts";
import { redactBoundarySecrets, secretBoundaryLookahead } from "../core/scrub.ts";
import { notFoundReason } from "./path-suggest.ts";
import { extractPdfPages, formatPdfPages, isPdfMagic } from "./pdf-text.ts";

const MAX_BYTES = 65536;
const PDF_MAX_RAW = 8 * 1024 * 1024;

export const readFileInputSchema = z.strictObject({
  path: z.string().min(1),
});

export function checkReadPath(
  args: unknown,
  projectRoot: string,
  opts?: {
    allowedRoots?: readonly string[];
    stateDir?: string;
    harnessRoot?: string;
    autoTier?: boolean;
    suggest?: boolean;
    refusedSkillFile?: (abs: string) => string | null;
    allowedSkillRoots?: readonly string[];
  },
): (ResolvedTarget & { matchedRootReal: string; inProjectRoot: boolean; autoRoot?: string }) | { reason: string } {
  if (typeof args !== "object" || args === null) return { reason: "args must be an object" };
  const p = (args as Record<string, unknown>).path;
  const missing = (): { reason: string } => ({ reason: opts?.suggest === false ? `path not found: ${p}` : notFoundReason(projectRoot, p as string, opts?.stateDir) });
  if (typeof p !== "string" || p.length === 0) return { reason: "path must be a non-empty string" };
  const sanitized = sanitizePathInput(p);
  if (!sanitized.ok) return { reason: sanitized.reason };
  const extraRoots =
    opts?.allowedSkillRoots && opts.allowedSkillRoots.length > 0
      ? [...(opts.allowedRoots ?? []), ...opts.allowedSkillRoots]
      : (opts?.allowedRoots ?? []);
  const r = resolveInAllowedRoots(projectRoot, extraRoots, p, opts?.autoTier === true ? { autoTier: true } : undefined);
  if (r.status === "escape") return { reason: `path escapes project root: ${p}` };
  if (r.status === "missing") return missing();
  if (r.status === "unreadable") return { reason: `path unreachable: ${p} (${r.detail})` };
  const base = r.abs.split(/[/\\]/).pop() ?? "";
  if (isSecretPath(r.abs, opts?.stateDir)) return { reason: `secret file refused: ${base}` };
  const refusedSkill = opts?.refusedSkillFile?.(r.abs);
  if (refusedSkill) return { reason: refusedSkill };
  let st;
  try {
    st = lstatSync(r.abs);
  } catch {
    return missing();
  }
  if (st.isSymbolicLink()) return { reason: `symlink file refused: ${p}` };
  if (st.isDirectory()) return { reason: `path is a directory: ${p}` };
  if (!st.isFile()) return { reason: `not a regular file: ${p}` };
  if (st.nlink > 1) return { reason: `hardlinked file refused (nlink=${st.nlink}): ${p}` };
  return { abs: r.abs, size: st.size, mtimeMs: st.mtimeMs, exists: true, effectiveEffectClass: "read", matchedRootReal: r.matchedRootReal, inProjectRoot: r.inProjectRoot, ...(r.autoRoot ? { autoRoot: r.autoRoot } : {}) };
}

function trimCharBoundary(buf: Buffer, end: number, total: number): number {
  while (end > 0 && end < total && (buf[end] & 0xc0) === 0x80) end--;
  if (end < total && end > 0 && (buf[end - 1] & 0xc0) === 0xc0) end--;
  return end;
}

export function fitJson(content: string, cap: number): string {
  if (Buffer.byteLength(JSON.stringify(content), "utf8") <= cap) return content;
  let lo = 0;
  let hi = content.length;
  const clean = (s: string): string => {
    const last = s.charCodeAt(s.length - 1);
    return last >= 0xd800 && last <= 0xdbff ? s.slice(0, -1) : s;
  };
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(JSON.stringify(clean(content.slice(0, mid))), "utf8") <= cap) lo = mid;
    else hi = mid - 1;
  }
  return clean(redactBoundarySecrets(content, lo));
}

function readPdfBounded(fd: number, totalSize: number, cap: number): { content: string; bytesRead: number; truncated: boolean } {
  const toRead = Math.min(totalSize, PDF_MAX_RAW);
  const raw = Buffer.allocUnsafe(toRead);
  let offset = 0;
  while (offset < toRead) {
    const n = readSync(fd, raw, offset, toRead - offset, offset);
    if (n === 0) break;
    offset += n;
  }
  const full = formatPdfPages(extractPdfPages(raw.subarray(0, offset)));
  const buf = Buffer.from(full, "utf8");
  const rawTruncated = totalSize > toRead;
  if (buf.length <= cap && !rawTruncated) {
    return { content: fitJson(full, 262144), bytesRead: buf.length, truncated: false };
  }
  let end = Math.min(cap, buf.length);
  while (end > 0 && end < buf.length && (buf[end]! & 0xc0) === 0x80) end--;
  if (end < buf.length && end > 0 && (buf[end - 1]! & 0xc0) === 0xc0) end--;
  const cutChars = buf.subarray(0, end).toString("utf8").length;
  return { content: fitJson(redactBoundarySecrets(full, cutChars), 262144), bytesRead: end, truncated: true };
}

export function readBounded(
  abs: string,
  expectedSize: number,
  expectedMtimeMs: number,
  cap: number = MAX_BYTES,
): { content: string; bytesRead: number; truncated: boolean } {
  const fd = openSync(abs, "r");
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.nlink > 1 || fst.size !== expectedSize || fst.mtimeMs !== expectedMtimeMs) {
      throw new Error("file changed between check and read");
    }
    const magic = Buffer.alloc(5);
    const mn = readSync(fd, magic, 0, 5, 0);
    if (mn === 5 && isPdfMagic(magic)) return readPdfBounded(fd, fst.size, cap);
    const readSize = cap + secretBoundaryLookahead();
    const buf = Buffer.alloc(readSize);
    const n = readSync(fd, buf, 0, readSize, 0);
    if (buf.subarray(0, Math.min(n, cap + 1)).includes(0)) throw new Error("binary file refused: NUL byte detected");
    const truncated = n > cap;
    const end = truncated ? trimCharBoundary(buf, cap, n) : n;
    if (!truncated) {
      return { content: fitJson(buf.subarray(0, end).toString("utf8"), 262144), bytesRead: end, truncated };
    }
    const lookEnd = n < buf.length ? n : trimCharBoundary(buf, n, n);
    const cutChars = buf.subarray(0, end).toString("utf8").length;
    const safe = redactBoundarySecrets(buf.subarray(0, lookEnd).toString("utf8"), cutChars);
    return { content: fitJson(safe, 262144), bytesRead: end, truncated };
  } finally {
    closeSync(fd);
  }
}

export function readProjectFile(
  projectRoot: string,
  relPath: string,
  opts?: { stateDir?: string; harnessRoot?: string },
): { ok: true; content: string; bytesRead: number; truncated: boolean } | { ok: false; reason: string } {
  try {
    const r = checkReadPath({ path: relPath }, projectRoot, { stateDir: opts?.stateDir, harnessRoot: opts?.harnessRoot, suggest: false });
    if ("reason" in r) return { ok: false, reason: r.reason };
    if (r.mtimeMs === undefined) return { ok: false, reason: `file changed or vanished between check and read: ${relPath}` };
    const out = readBounded(r.abs, r.size, r.mtimeMs);
    return { ok: true, content: out.content, bytesRead: out.bytesRead, truncated: out.truncated };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

export const readFileTool: ToolDef = {
  name: "read_file",
  version: "1.0.0",
  description: "Read a UTF-8 text file inside the project workspace. PDF files are text-extracted per page.",
  inputSchema: readFileInputSchema,
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  reversibility: "reversible",
  paths: ["path"],
  validate: deriveValidate(readFileInputSchema, (args, projectRoot) => {
    const r = checkReadPath(args, projectRoot);
    return "reason" in r ? r.reason : null;
  }),
  resolve: (args, projectRoot, opts) => checkReadPath(args, projectRoot, opts),
  run: (args, ctx) => {
    const p = (args as { path: string }).path;
    if (ctx.abs) {
      const s = statRegular(ctx.abs);
      if (!s) throw new Error(`file changed or vanished between check and read: ${p}`);
      const { content, bytesRead, truncated } = readBounded(ctx.abs, s.size, s.mtimeMs);
      return { path: p, abs: ctx.abs, size_at_check: s.size, bytes_read: bytesRead, truncated, content };
    }
    const r = checkReadPath(args, ctx.projectRoot, {
      allowedRoots: ctx.allowedRoots,
      stateDir: ctx.stateDir,
      harnessRoot: ctx.harnessRoot,
      refusedSkillFile: ctx.refusedSkillFile,
      allowedSkillRoots: ctx.allowedSkillRoots,
    });
    if ("reason" in r) throw new Error(r.reason);
    if (r.mtimeMs === undefined) throw new Error(`file changed or vanished between check and read: ${p}`);
    const { content, bytesRead, truncated } = readBounded(r.abs, r.size, r.mtimeMs);
    return { path: p, abs: r.abs, size_at_check: r.size, bytes_read: bytesRead, truncated, content };
  },
};
export type { ToolDef } from "./contracts.ts";
