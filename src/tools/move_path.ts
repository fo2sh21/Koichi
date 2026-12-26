import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { z } from "zod";
import { inExtraRoot } from "./paths.ts";
import { sha256Hex } from "../core/state-dir.ts";
import {
  containedIn,
  deriveValidate,
  isDotGitWritePath,
  isPolicyWritePath,
  isSecretPath,
  isSelfConfigWritePath,
  norm,
  resolveInAllowedRoots,
  sanitizePathInput,
  type Classification,
  type MovedFileRecord,
  type ResolvedTarget,
  type ToolContext,
  type ToolDef,
} from "./contracts.ts";
import { backupOneFile, collectTreeFiles, refuseSecretTreeReason, type FileBackup } from "./effect-backup.ts";

const realpath = realpathSync.native;

export const movePathInputSchema = z.strictObject({
  from: z.string().min(1),
  to: z.string().min(1),
  overwrite: z.boolean().optional(),
});

export interface MovePathOutput {
  from: string;
  to: string;
  overwrite: boolean;
  fromAbs: string;
  abs: string;
  fromKind: "file" | "directory";
  toKindBefore: "file" | "directory" | null;
  existedBefore: boolean;
  preSha256: string | null;
  preSize: number | null;
  preMtimeMs: number | null;
  backupBlobRef: string | null;
  backupExcludedReason?: string;
  postSha256: string | null;
  postSize: number | null;
  postMtimeMs: number | null;
  postBlobRef: string | null;
  fromPreSha256: string | null;
  fromBackupBlobRef: string | null;
  fromBackupExcludedReason?: string;
  movedFiles: MovedFileRecord[];
  createdDirs: string[];
}

interface CheckedMove {
  from: string;
  to: string;
  overwrite: boolean;
  fromAbs: string;
  toAbs: string;
  fromInProject: boolean;
  toInProject: boolean;
  toMatchedRootReal: string;
  fromKind: "file" | "directory";
  toExists: boolean;
  toKindBefore: "file" | "directory" | null;
  effectiveEffectClass: "file_write" | "self_config";
}

export function checkMovePaths(
  args: unknown,
  projectRoot: string,
  opts?: { allowedRoots?: readonly string[]; stateDir?: string; harnessRoot?: string; autoTier?: boolean },
): (ResolvedTarget & { matchedRootReal: string; inProjectRoot: boolean; move: CheckedMove; autoRoot?: string }) | { reason: string } {
  if (typeof args !== "object" || args === null) return { reason: "args must be an object" };
  const rec = args as Record<string, unknown>;
  const from = rec.from;
  const to = rec.to;
  if (typeof from !== "string" || from.length === 0) return { reason: "from must be a non-empty string" };
  if (typeof to !== "string" || to.length === 0) return { reason: "to must be a non-empty string" };
  const overwrite = rec.overwrite === true;
  if (rec.overwrite !== undefined && typeof rec.overwrite !== "boolean") {
    return { reason: "overwrite must be a boolean" };
  }
  const sanitizedFrom = sanitizePathInput(from);
  if (!sanitizedFrom.ok) return { reason: sanitizedFrom.reason };
  const sanitizedTo = sanitizePathInput(to);
  if (!sanitizedTo.ok) return { reason: sanitizedTo.reason };

  const rFrom = resolveInAllowedRoots(projectRoot, opts?.allowedRoots ?? [], from, opts?.autoTier === true ? { autoTier: true } : undefined);
  if (rFrom.status === "escape") return { reason: `path escapes project root: ${from}` };
  if (rFrom.status === "unreadable") return { reason: `path unreachable: ${from} (${rFrom.detail})` };
  const rTo = resolveInAllowedRoots(projectRoot, opts?.allowedRoots ?? [], to, opts?.autoTier === true ? { autoTier: true } : undefined);
  if (rTo.status === "escape") return { reason: `path escapes project root: ${to}` };
  if (rTo.status === "unreadable") return { reason: `path unreachable: ${to} (${rTo.detail})` };

  const fromAbs = rFrom.status === "ok" ? rFrom.abs : rFrom.candidateAbs;
  const toAbs = rTo.status === "ok" ? rTo.abs : rTo.candidateAbs;
  if (norm(fromAbs) === norm(toAbs)) return { reason: "move source and target are the same path" };

  const dotGitWrite = isDotGitWritePath(fromAbs) || isDotGitWritePath(toAbs);
  if (isSecretPath(fromAbs, opts?.stateDir) && !isPolicyWritePath(fromAbs, projectRoot, undefined, opts?.stateDir)) {
    return { reason: `secret file refused: ${fromAbs.split(/[/\\]/).pop() ?? ""}` };
  }
  if (isSecretPath(toAbs, opts?.stateDir) && !isPolicyWritePath(toAbs, projectRoot, undefined, opts?.stateDir)) {
    return { reason: `secret file refused: ${toAbs.split(/[/\\]/).pop() ?? ""}` };
  }
  const effectiveEffectClass =
    dotGitWrite || isSelfConfigWritePath(fromAbs, opts?.harnessRoot) || isSelfConfigWritePath(toAbs, opts?.harnessRoot)
      ? "self_config"
      : "file_write";

  if (rFrom.status !== "ok") return { reason: `move source not found: ${from}` };
  let fromLst;
  let fromSt;
  try {
    fromLst = lstatSync(fromAbs);
    fromSt = statSync(fromAbs);
  } catch {
    return { reason: `unable to stat move source: ${from}` };
  }
  if (fromLst.isSymbolicLink()) return { reason: `symlink source refused: ${from}` };
  if (!fromSt.isFile() && !fromSt.isDirectory()) {
    return { reason: `move source is not a regular file or directory: ${from}` };
  }
  if (fromSt.isFile() && fromSt.nlink > 1) {
    return { reason: `hardlinked source refused (nlink=${fromSt.nlink}): ${from}` };
  }
  if (norm(fromAbs) === norm(rFrom.matchedRootReal)) return { reason: "refusing to move the project root itself" };
  const fromReal = realpath(fromAbs);
  if (fromReal !== fromAbs || !containedIn(rFrom.matchedRootReal, fromReal)) {
    return { reason: `source canonical path mismatch: ${from}` };
  }
  const fromKind = fromSt.isDirectory() ? "directory" : "file";
  if (fromKind === "directory") {
    const treeReason = refuseSecretTreeReason(fromAbs, { projectRoot }, opts?.stateDir);
    if (treeReason) return { reason: treeReason };
  }

  let toExists = false;
  let toKindBefore: "file" | "directory" | null = null;
  if (rTo.status === "ok") {
    let toLst;
    let toSt;
    try {
      toLst = lstatSync(toAbs);
      toSt = statSync(toAbs);
    } catch {
      return { reason: `unable to stat move target: ${to}` };
    }
    if (toLst.isSymbolicLink()) return { reason: `symlink target refused: ${to}` };
    if (norm(toAbs) === norm(rTo.matchedRootReal)) return { reason: "refusing to move onto the project root itself" };
    if (!toSt.isFile() && !toSt.isDirectory()) {
      return { reason: `move target is not a regular file or directory: ${to}` };
    }
    toExists = true;
    toKindBefore = toSt.isDirectory() ? "directory" : "file";
    if (toKindBefore === "directory") {
      const treeReason = refuseSecretTreeReason(toAbs, { projectRoot }, opts?.stateDir);
      if (treeReason) return { reason: treeReason };
    }
    if (!overwrite) return { reason: `move target exists (pass overwrite: true to replace): ${to}` };
    if (fromKind !== toKindBefore) {
      return { reason: `move source/target kind mismatch (${fromKind} onto ${toKindBefore}): ${to}` };
    }
    if (toKindBefore === "directory") {
      let kids: string[];
      try {
        kids = readdirSync(toAbs);
      } catch {
        return { reason: `unable to read move target directory: ${to}` };
      }
      if (kids.length > 0) return { reason: `move target directory is not empty: ${to}` };
    }
    if (toKindBefore === "file" && toSt.nlink > 1) {
      return { reason: `hardlinked target refused (nlink=${toSt.nlink}): ${to}` };
    }
  } else {
    let parentLst;
    try {
      parentLst = lstatSync(dirname(toAbs));
    } catch {
      return { reason: `move target parent directory is missing: ${to}` };
    }
    if (parentLst.isSymbolicLink() || !parentLst.isDirectory()) {
      return { reason: `move target parent is not a regular directory: ${to}` };
    }
  }

  const fromOutside = !rFrom.inProjectRoot;
  const move: CheckedMove = {
    from, to, overwrite, fromAbs, toAbs,
    fromInProject: rFrom.inProjectRoot,
    toInProject: rTo.inProjectRoot,
    toMatchedRootReal: rTo.matchedRootReal,
    fromKind, toExists, toKindBefore, effectiveEffectClass,
  };
  return {
    abs: fromOutside ? fromAbs : toAbs,
    size: fromKind === "file" ? fromSt.size : 0,
    mtimeMs: fromSt.mtimeMs,
    exists: true,
    effectiveEffectClass,
    matchedRootReal: fromOutside ? rFrom.matchedRootReal : rTo.matchedRootReal,
    inProjectRoot: move.fromInProject && move.toInProject,
    ...((fromOutside ? rFrom.autoRoot : rTo.autoRoot) ? { autoRoot: (fromOutside ? rFrom.autoRoot : rTo.autoRoot) as string } : {}),
    move,
  };
}

export const movePathTool: ToolDef = {
  name: "move_path",
  version: "1.0.0",
  description: "Move a file or directory to a new path, checkpointing both sides first.",
  inputSchema: movePathInputSchema,
  schemaVersion: 1,
  tier: "write",
  effectClass: "file_write",
  reversibility: "reversible",
  paths: ["from", "to"],
  autoGrant: true,
  classify: (args, ctx): Classification => {
    const r = checkMovePaths(args, ctx.projectRoot, {
      allowedRoots: ctx.allowedRoots,
      stateDir: ctx.stateDir,
      harnessRoot: ctx.harnessRoot,
      ...(ctx.autoTier !== undefined ? { autoTier: ctx.autoTier } : {}),
    });
    if ("reason" in r) throw new Error(r.reason);
    return {
      effectClass: r.move.effectiveEffectClass,
      readOnly: false,
      grantKey: "move_path",
      outsideWrite:
        !(r.move.fromInProject || inExtraRoot(r.move.fromAbs, ctx.extraProjectRoots)) ||
        !(r.move.toInProject || inExtraRoot(r.move.toAbs, ctx.extraProjectRoots)),
      runsProjectCode: false,
    };
  },
  classifyRange: ["file_write", "self_config"],
  validate: deriveValidate(movePathInputSchema, (args, projectRoot) => {
    const r = checkMovePaths(args, projectRoot);
    return "reason" in r ? r.reason : null;
  }),
  resolve: (args, projectRoot, opts) => checkMovePaths(args, projectRoot, opts),
  run: (args, ctx): MovePathOutput => {
    const checked = checkMovePaths(args, ctx.projectRoot, {
      allowedRoots: ctx.allowedRoots,
      stateDir: ctx.stateDir,
      harnessRoot: ctx.harnessRoot,
    });
    if ("reason" in checked) throw new Error(checked.reason);
    const mv = checked.move;
    const fromAbs = mv.fromAbs;
    const toAbs = mv.toAbs;

    const fromFiles: FileBackup[] = [];
    const movedDirs: string[] = [];
    if (mv.fromKind === "file") {
      fromFiles.push(backupOneFile(fromAbs, ctx));
    } else {
      collectTreeFiles(fromAbs, ctx, fromFiles, movedDirs);
    }
    let toBackup: FileBackup | null = null;
    if (mv.toExists && mv.toKindBefore === "file") {
      toBackup = backupOneFile(toAbs, ctx);
    }

    const fromNow = lstatSync(fromAbs);
    if (fromNow.isSymbolicLink() || fromNow.isFile() !== (mv.fromKind === "file")) {
      throw new Error(`TOCTOU detected: move source changed before move: ${mv.from}`);
    }
    if (existsSync(toAbs) !== mv.toExists) {
      throw new Error(`TOCTOU detected: move target appeared or vanished before move: ${mv.to}`);
    }
    if (toBackup && sha256Hex(readFileSync(toAbs)) !== toBackup.sha256) {
      throw new Error(`TOCTOU detected: move target hash changed before move: ${mv.to}`);
    }

    const tmpAbs = join(dirname(toAbs), `.move-${randomBytes(8).toString("hex")}.tmp`);
    try {
      if (mv.toExists) {
        if (mv.toKindBefore === "file") unlinkSync(toAbs);
        else rmdirSync(toAbs);
      }
      try {
        renameSync(fromAbs, toAbs);
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== "EXDEV") throw e;
        if (mv.fromKind === "file") copyFileSync(fromAbs, tmpAbs);
        else cpSync(fromAbs, tmpAbs, { recursive: true });
        if (!existsSync(tmpAbs)) throw new Error(`cross-volume copy failed for move: ${mv.from}`);
        if (mv.fromKind === "file" && sha256Hex(readFileSync(tmpAbs)) !== fromFiles[0]!.sha256) {
          throw new Error(`cross-volume copy hash mismatch for move: ${mv.from}`);
        }
        renameSync(tmpAbs, toAbs);
        if (mv.fromKind === "file") unlinkSync(fromAbs);
        else rmSync(fromAbs, { recursive: true, force: true });
      }
    } catch (e) {
      try {
        rmSync(tmpAbs, { recursive: true, force: true });
      } catch {}
      throw e;
    }

    const toNow = lstatSync(toAbs);
    if (toNow.isFile() !== (mv.fromKind === "file") || toNow.isDirectory() !== (mv.fromKind === "directory")) {
      throw new Error(`move failed: target has wrong kind after move: ${mv.to}`);
    }

    const movedFiles: MovedFileRecord[] = fromFiles.map((f) => ({
      fromAbs: f.abs,
      toAbs: mv.fromKind === "file" ? toAbs : toAbs + f.abs.slice(fromAbs.length),
      sha256: f.sha256,
      size: f.size,
      blobRef: f.blobRef,
      ...(f.excludedReason ? { blobExcludedReason: f.excludedReason } : {}),
      toExistedBefore: mv.fromKind === "file" ? mv.toExists : false,
      toPreSha256: mv.fromKind === "file" ? (toBackup?.sha256 ?? null) : null,
      toBackupBlobRef: mv.fromKind === "file" ? (toBackup?.blobRef ?? null) : null,
    }));

    const createdDirs: string[] = [];
    if (mv.fromKind === "directory" && !mv.toExists) {
      const rootReal = mv.toMatchedRootReal;
      const rootPref = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
      for (const d of movedDirs) {
        const mapped = toAbs + d.slice(fromAbs.length);
        createdDirs.push(mapped.startsWith(rootPref) ? mapped.slice(rootPref.length) : mapped);
      }
    }

    const first = fromFiles[0] ?? null;
    const postStat = statSync(toAbs);
    return {
      from: mv.from,
      to: mv.to,
      overwrite: mv.overwrite,
      fromAbs,
      abs: toAbs,
      fromKind: mv.fromKind,
      toKindBefore: mv.toKindBefore,
      existedBefore: mv.toExists,
      preSha256: toBackup?.sha256 ?? null,
      preSize: toBackup?.size ?? null,
      preMtimeMs: toBackup?.mtimeMs ?? null,
      backupBlobRef: toBackup?.blobRef ?? null,
      ...(toBackup?.excludedReason ? { backupExcludedReason: toBackup.excludedReason } : {}),
      postSha256: mv.fromKind === "file" ? (first?.sha256 ?? null) : null,
      postSize: mv.fromKind === "file" ? (first?.size ?? null) : postStat.size,
      postMtimeMs: postStat.mtimeMs,
      postBlobRef: mv.fromKind === "file" ? (first?.blobRef ?? null) : null,
      fromPreSha256: mv.fromKind === "file" ? (first?.sha256 ?? null) : null,
      fromBackupBlobRef: mv.fromKind === "file" ? (first?.blobRef ?? null) : null,
      ...(mv.fromKind === "file" && first?.excludedReason ? { fromBackupExcludedReason: first.excludedReason } : {}),
      movedFiles,
      createdDirs,
    };
  },
};
