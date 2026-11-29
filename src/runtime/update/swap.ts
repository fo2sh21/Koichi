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
  exePath?: string;
  downloadedPath: string;
}): Promise<{ exePath: string; oldPath: string }> {
  const exePath = opts.exePath ?? process.execPath;
  const oldPath = oldExePath(exePath);
  await fs.unlink(oldPath).catch(() => undefined);
  try {
    await fs.rename(exePath, oldPath);
  } catch (e) {
    throw new Error(
      `cannot move the running binary aside (${exeBaseName(exePath)} -> ${OLD_EXE_NAME}): ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  try {
    await fs.rename(opts.downloadedPath, exePath);
  } catch (e) {
    throw new Error(
      `downloaded the new binary but cannot install it: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  return { exePath, oldPath };
}

export async function cleanupOldExecutable(exePath: string = process.execPath): Promise<boolean> {
  try {
    await fs.unlink(oldExePath(exePath));
    return true;
  } catch {
    return false;
  }
}
