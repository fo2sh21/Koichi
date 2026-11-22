import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_BLOB_BYTES, sha256Hex, storeBlob } from "../core/state-dir.ts";
import { isSecretPath } from "./contracts.ts";
import type { ToolContext } from "./contracts.ts";

export interface FileBackup {
  abs: string;
  sha256: string;
  size: number;
  mtimeMs: number;
  blobRef: string | null;
  excludedReason?: string;
}

export function backupOneFile(abs: string, ctx: ToolContext): FileBackup {
  const bytes = readFileSync(abs);
  const lst = lstatSync(abs);
  const backup: FileBackup = { abs, sha256: sha256Hex(bytes), size: bytes.byteLength, mtimeMs: lst.mtimeMs, blobRef: null };
  if (!ctx.stateDir) {
    backup.excludedReason = "no_state_dir";
  } else if (bytes.byteLength > MAX_BLOB_BYTES) {
    backup.excludedReason = "over_blob_cap";
  } else {
    try {
      backup.blobRef = storeBlob(ctx.stateDir, bytes, {
        sourcePath: abs,
        harnessRootReal: ctx.harnessRoot,
        allowBinary: true,
      });
    } catch {
      backup.excludedReason = "blob_store_refused";
    }
  }
  return backup;
}

export function collectTreeFiles(dirAbs: string, ctx: ToolContext, out: FileBackup[], dirsOut?: string[]): void {
  if (dirsOut) dirsOut.push(dirAbs);
  for (const name of readdirSync(dirAbs)) {
    const full = join(dirAbs, name);
    const lst = lstatSync(full);
    if (lst.isSymbolicLink()) {
      throw new Error(`refused: tree contains symlink: ${full}`);
    }
    if (lst.isDirectory()) {
      collectTreeFiles(full, ctx, out, dirsOut);
      continue;
    }
    if (!lst.isFile() || lst.nlink > 1) {
      throw new Error(`refused: tree contains non-regular file: ${full}`);
    }
    out.push(backupOneFile(full, ctx));
  }
}

export function refuseSecretTreeReason(dirAbs: string, ctx: ToolContext, stateDir?: string): string | null {
  const files: FileBackup[] = [];
  const dirs: string[] = [];
  try {
    collectTreeFiles(dirAbs, { ...ctx, stateDir: undefined }, files, dirs);
  } catch (e) {
    return e instanceof Error ? e.message : "refused: unable to walk directory tree";
  }
  for (const abs of dirs) {
    if (isSecretPath(abs, stateDir)) return `secret file refused: ${abs.split(/[/\\]/).pop() ?? ""}`;
  }
  for (const f of files) {
    if (isSecretPath(f.abs, stateDir)) return `secret file refused: ${f.abs.split(/[/\\]/).pop() ?? ""}`;
  }
  return null;
}
