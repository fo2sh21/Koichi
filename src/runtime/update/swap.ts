import { promises as fs } from "node:fs";
import { basename, dirname, join } from "node:path";

export const OLD_EXE_NAME = "koichi.old.exe";

export function oldExePath(exePath: string): string {
  return join(dirname(exePath), OLD_EXE_NAME);
}

export function exeBaseName(exePath: string): string {
  return basename(exePath);
}

export async function swapExecutable(opts: {
  exePath: string;
  downloadedPath: string;
  platform?: NodeJS.Platform;
}): Promise<{ exePath: string; oldPath: string | null }> {
  if (opts.exePath.length === 0) throw new Error("swapExecutable requires an explicit exePath");
  if ((opts.platform ?? process.platform) !== "win32") {
    await fs.chmod(opts.downloadedPath, 0o755);
    await fs.rename(opts.downloadedPath, opts.exePath);
    return { exePath: opts.exePath, oldPath: null };
  }
  const oldPath = oldExePath(opts.exePath);
  const stale = await fs.lstat(oldPath).catch(() => undefined);
  if (stale !== undefined && !stale.isFile()) {
    throw new Error(
      `cannot install update: ${oldPath} is not a regular file; remove it and retry`,
    );
  }
  await fs.unlink(oldPath).catch(() => undefined);
  try {
    await fs.rename(opts.exePath, oldPath);
  } catch (e) {
    throw new Error(
      `cannot move the running binary aside (${exeBaseName(opts.exePath)} -> ${OLD_EXE_NAME}): ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  try {
    await fs.rename(opts.downloadedPath, opts.exePath);
  } catch (e) {
    await fs.rename(oldPath, opts.exePath).catch(() => undefined);
    throw new Error(
      `downloaded the new binary but cannot install it: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  return { exePath: opts.exePath, oldPath };
}

export async function cleanupOldExecutable(exePath: string): Promise<boolean> {
  if (exePath.length === 0) throw new Error("cleanupOldExecutable requires an explicit exePath");
  try {
    await fs.unlink(oldExePath(exePath));
    return true;
  } catch {
    return false;
  }
}
