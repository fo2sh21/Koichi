import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync } from "node:fs";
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
  type DeletedFileRecord,
  type ResolvedTarget,
  type ToolContext,
  type ToolDef,
} from "./contracts.ts";
import { backupOneFile, collectTreeFiles, refuseSecretTreeReason, type FileBackup } from "./effect-backup.ts";

const realpath = realpathSync.native;

export const deletePathInputSchema = z.strictObject({
  path: z.string().min(1),
  recursive: z.boolean().optional(),
});

export interface DeletePathOutput {
  path: string;
  abs: string;
  kind: "file" | "directory";
  recursive: boolean;
  existedBefore: boolean;
  deletedFiles: DeletedFileRecord[];
  createdDirs: string[];
}

interface CheckedDelete {
  path: string;
  recursive: boolean;
  abs: string;
  inProjectRoot: boolean;
  matchedRootReal: string;
  kind: "file" | "directory";
  effectiveEffectClass: "file_write" | "persistent_effect" | "self_config";
}

export function checkDeletePath(
  args: unknown,
  projectRoot: string,
  opts?: { allowedRoots?: readonly string[]; stateDir?: string; harnessRoot?: string; autoTier?: boolean },
): (ResolvedTarget & { matchedRootReal: string; inProjectRoot: boolean; del: CheckedDelete; autoRoot?: string }) | { reason: string } {
  if (typeof args !== "object" || args === null) return { reason: "args must be an object" };
  const rec = args as Record<string, unknown>;
  const p = rec.path;
  if (typeof p !== "string" || p.length === 0) return { reason: "path must be a non-empty string" };
  const recursive = rec.recursive === true;
  if (rec.recursive !== undefined && typeof rec.recursive !== "boolean") {
    return { reason: "recursive must be a boolean" };
  }

  const sanitized = sanitizePathInput(p);
  if (!sanitized.ok) return { reason: sanitized.reason };

  const r = resolveInAllowedRoots(projectRoot, opts?.allowedRoots ?? [], p, opts?.autoTier === true ? { autoTier: true } : undefined);
  if (r.status === "escape") return { reason: `path escapes project root: ${p}` };
  if (r.status === "unreadable") return { reason: `path unreachable: ${p} (${r.detail})` };
  const targetAbs = r.status === "ok" ? r.abs : r.candidateAbs;

  const dotGitWrite = isDotGitWritePath(targetAbs);
  if (isSecretPath(targetAbs, opts?.stateDir) && !isPolicyWritePath(targetAbs, projectRoot, undefined, opts?.stateDir)) {
    return { reason: `secret file refused: ${targetAbs.split(/[/\\]/).pop() ?? ""}` };
  }
  if (r.status !== "ok") return { reason: `delete target not found: ${p}` };

  let lst;
  let st;
  try {
    lst = lstatSync(targetAbs);
    st = statSync(targetAbs);
  } catch {
    return { reason: `unable to stat delete target: ${p}` };
  }
  if (lst.isSymbolicLink()) return { reason: `symlink target refused: ${p}` };
  if (norm(targetAbs) === norm(r.matchedRootReal)) return { reason: "refusing to delete the project root itself" };
  const leafReal = realpath(targetAbs);
  if (leafReal !== targetAbs || !containedIn(r.matchedRootReal, leafReal)) {
    return { reason: `target canonical path mismatch: ${p}` };
  }
  const kind = st.isDirectory() ? "directory" : "file";
  if (kind === "file" && (!st.isFile() || st.nlink > 1)) {
    return { reason: `delete target is not a regular file: ${p}` };
  }
  if (kind === "directory" && !recursive) {
    return { reason: `target is a directory (pass recursive: true to delete): ${p}` };
  }
  if (kind === "directory") {
    const treeReason = refuseSecretTreeReason(targetAbs, { projectRoot }, opts?.stateDir);
    if (treeReason) return { reason: treeReason };
  }

  const effectiveEffectClass =
    dotGitWrite || isSelfConfigWritePath(targetAbs, opts?.harnessRoot)
      ? "self_config"
      : kind === "directory"
        ? "persistent_effect"
        : "file_write";
  const del: CheckedDelete = {
    path: p, recursive, abs: targetAbs,
    inProjectRoot: r.inProjectRoot,
    matchedRootReal: r.matchedRootReal,
    kind, effectiveEffectClass,
  };
  return {
    abs: targetAbs,
    size: kind === "file" ? st.size : 0,
    mtimeMs: st.mtimeMs,
    exists: true,
    effectiveEffectClass,
    matchedRootReal: r.matchedRootReal,
    inProjectRoot: r.inProjectRoot,
    ...(r.autoRoot ? { autoRoot: r.autoRoot } : {}),
    del,
  };
}

export const deletePathTool: ToolDef = {
  name: "delete_path",
  version: "1.0.0",
  description: "Delete a file, or a directory with recursive: true, checkpointing contents first.",
  inputSchema: deletePathInputSchema,
  schemaVersion: 1,
  tier: "write",
  effectClass: "file_write",
  reversibility: "reversible",
  paths: ["path"],
  autoGrant: true,
  classify: (args, ctx): Classification => {
    const r = checkDeletePath(args, ctx.projectRoot, {
      allowedRoots: ctx.allowedRoots,
      stateDir: ctx.stateDir,
      harnessRoot: ctx.harnessRoot,
      ...(ctx.autoTier !== undefined ? { autoTier: ctx.autoTier } : {}),
    });
    if ("reason" in r) throw new Error(r.reason);
    return {
      effectClass: r.del.effectiveEffectClass,
      readOnly: false,
      grantKey: "delete_path",
      outsideWrite: !r.del.inProjectRoot && !inExtraRoot(r.del.abs, ctx.extraProjectRoots),
      runsProjectCode: false,
    };
  },
  classifyRange: ["file_write", "persistent_effect", "self_config"],
  validate: deriveValidate(deletePathInputSchema, (args, projectRoot) => {
    const r = checkDeletePath(args, projectRoot);
    return "reason" in r ? r.reason : null;
  }),
  resolve: (args, projectRoot, opts) => checkDeletePath(args, projectRoot, opts),
  run: (args, ctx): DeletePathOutput => {
    const checked = checkDeletePath(args, ctx.projectRoot, {
      allowedRoots: ctx.allowedRoots,
      stateDir: ctx.stateDir,
      harnessRoot: ctx.harnessRoot,
    });
    if ("reason" in checked) throw new Error(checked.reason);
    const del = checked.del;
    const targetAbs = del.abs;

    const files: FileBackup[] = [];
    if (del.kind === "file") {
      files.push(backupOneFile(targetAbs, ctx));
    } else {
      collectTreeFiles(targetAbs, ctx, files);
    }

    const nowLst = lstatSync(targetAbs);
    if (nowLst.isSymbolicLink() || nowLst.isDirectory() !== (del.kind === "directory")) {
      throw new Error(`TOCTOU detected: delete target changed before delete: ${del.path}`);
    }
    if (del.kind === "file" && sha256Hex(readFileSync(targetAbs)) !== files[0]!.sha256) {
      throw new Error(`TOCTOU detected: delete target hash changed before delete: ${del.path}`);
    }

    if (del.kind === "file") {
      unlinkSync(targetAbs);
    } else {
      rmSync(targetAbs, { recursive: true, force: true });
    }
    if (existsSync(targetAbs)) {
      throw new Error(`delete failed: target still present after delete: ${del.path}`);
    }

    return {
      path: del.path,
      abs: targetAbs,
      kind: del.kind,
      recursive: del.recursive,
      existedBefore: true,
      deletedFiles: files.map((f) => ({
        abs: f.abs,
        preSha256: f.sha256,
        backupBlobRef: f.blobRef,
        ...(f.excludedReason ? { blobExcludedReason: f.excludedReason } : {}),
      })),
      createdDirs: [],
    };
  },
};
