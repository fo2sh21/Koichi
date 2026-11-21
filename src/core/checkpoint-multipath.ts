import { homedir } from "node:os";
import { sep } from "node:path";
import {
  hashCanonicalPath,
  resolveInAllowedRoots,
  type DeletedFileRecord,
  type MovedFileRecord,
  type Reversibility,
} from "../tools/contracts.ts";

export interface MultiPathWrite {
  tool: string;
  reversibility: Reversibility;
  abs: string;
  absHash: string;
  existedBefore: boolean;
  preSha256: string | null;
  postSha256: string;
  backupBlobRef: string | null;
  expectAbsent: boolean;
  createdDirs: string[];
  rawOutput: unknown;
}

export function readMovedFiles(output: unknown): MovedFileRecord[] | null {
  const rec = output as { movedFiles?: unknown };
  if (!Array.isArray(rec.movedFiles)) return null;
  const out: MovedFileRecord[] = [];
  for (const m of rec.movedFiles) {
    const r = m as Record<string, unknown>;
    if (typeof r.fromAbs !== "string" || typeof r.toAbs !== "string" || typeof r.sha256 !== "string") continue;
    out.push({
      fromAbs: r.fromAbs,
      toAbs: r.toAbs,
      sha256: r.sha256,
      size: typeof r.size === "number" ? r.size : 0,
      blobRef: typeof r.blobRef === "string" ? r.blobRef : null,
      ...(typeof r.blobExcludedReason === "string" ? { blobExcludedReason: r.blobExcludedReason } : {}),
      toExistedBefore: r.toExistedBefore === true,
      toPreSha256: typeof r.toPreSha256 === "string" ? r.toPreSha256 : null,
      toBackupBlobRef: typeof r.toBackupBlobRef === "string" ? r.toBackupBlobRef : null,
    });
  }
  return out;
}

function readDeletedFiles(output: unknown): DeletedFileRecord[] | null {
  const rec = output as { deletedFiles?: unknown };
  if (!Array.isArray(rec.deletedFiles)) return null;
  const out: DeletedFileRecord[] = [];
  for (const d of rec.deletedFiles) {
    const r = d as Record<string, unknown>;
    if (typeof r.abs !== "string") continue;
    out.push({
      abs: r.abs,
      preSha256: typeof r.preSha256 === "string" ? r.preSha256 : null,
      backupBlobRef: typeof r.backupBlobRef === "string" ? r.backupBlobRef : null,
      ...(typeof r.blobExcludedReason === "string" ? { blobExcludedReason: r.blobExcludedReason } : {}),
    });
  }
  return out;
}

// Event payloads are stored with the home directory rewritten to "~"; expand it
// back before resolving so multi-path chains hash the same canonical path.
export function unscrubHomeDir(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith(`~${sep}`) || raw.startsWith("~/") || raw.startsWith("~\\")) return homedir() + raw.slice(1);
  return raw;
}

export function resolveCreatedDirs(output: { createdDirs?: unknown }, rootReal: string, allowedRoots: readonly string[]): string[] {
  if (!Array.isArray(output.createdDirs)) return [];
  return output.createdDirs
    .map((cd) => {
      if (typeof cd !== "string") return null;
      const r = resolveInAllowedRoots(rootReal, allowedRoots, unscrubHomeDir(cd));
      return r.status === "ok" ? r.abs : r.status === "missing" ? r.candidateAbs : null;
    })
    .filter((x): x is string => typeof x === "string");
}

export function hasMultiPathOutput(output: unknown): boolean {
  const moved = readMovedFiles(output);
  if (moved) return moved.length > 0;
  const deleted = readDeletedFiles(output);
  return deleted !== null && deleted.length > 0;
}

export function multiPathWrites(
  output: { abs?: unknown; createdDirs?: unknown },
  ctx: {
    tool: string;
    reversibility: Reversibility;
    projectRoot: string;
    allowedRoots: readonly string[];
    rootRealFor: (abs: string) => string;
  },
): MultiPathWrite[] {
  const moved = readMovedFiles(output);
  const deleted = moved ? null : readDeletedFiles(output);
  const resolveAbs = (raw: string): string => {
    const unscrubbed = unscrubHomeDir(raw);
    const r = resolveInAllowedRoots(ctx.projectRoot, ctx.allowedRoots, unscrubbed);
    return r.status === "ok" ? r.abs : r.status === "missing" ? r.candidateAbs : unscrubbed;
  };
  const anchorRaw = moved && moved.length > 0 ? moved[0]!.toAbs : output.abs;
  const anchorAbs = typeof anchorRaw === "string" ? resolveAbs(anchorRaw) : ctx.projectRoot;
  const createdDirs = resolveCreatedDirs(output, ctx.rootRealFor(anchorAbs), ctx.allowedRoots);
  const base = { tool: ctx.tool, reversibility: ctx.reversibility, createdDirs, rawOutput: output };
  const out: MultiPathWrite[] = [];
  for (const m of moved ?? []) {
    const toReal = resolveAbs(m.toAbs);
    const fromReal = resolveAbs(m.fromAbs);
    out.push({
      ...base,
      abs: toReal,
      absHash: hashCanonicalPath(toReal),
      existedBefore: m.toExistedBefore,
      preSha256: m.toPreSha256,
      postSha256: m.sha256,
      backupBlobRef: m.toBackupBlobRef,
      expectAbsent: false,
    });
    out.push({
      ...base,
      abs: fromReal,
      absHash: hashCanonicalPath(fromReal),
      existedBefore: true,
      preSha256: m.sha256,
      postSha256: "",
      backupBlobRef: m.blobRef,
      expectAbsent: true,
    });
  }
  for (const d of deleted ?? []) {
    const delReal = resolveAbs(d.abs);
    out.push({
      ...base,
      abs: delReal,
      absHash: hashCanonicalPath(delReal),
      existedBefore: true,
      preSha256: d.preSha256,
      postSha256: "",
      backupBlobRef: d.backupBlobRef,
      expectAbsent: true,
    });
  }
  return out;
}
