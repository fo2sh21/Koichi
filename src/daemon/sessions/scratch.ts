import { lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const SCRATCH_BASE_NAME = "koichi";
export const SCRATCH_ENV_BASE = "KOICHI_SCRATCH_BASE";
export const SCRATCH_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function scratchBaseDir(): string {
  const fromEnv = process.env[SCRATCH_ENV_BASE];
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;
  return join(tmpdir(), SCRATCH_BASE_NAME);
}

export function scratchDirFor(sessionId: string, baseDir: string = scratchBaseDir()): string {
  return join(baseDir, sessionId);
}

export function ensureScratchDir(sessionId: string, baseDir: string = scratchBaseDir()): string {
  const dir = scratchDirFor(sessionId, baseDir);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function removeScratchDir(sessionId: string, baseDir: string = scratchBaseDir()): void {
  if (!/^[\w-]+$/.test(sessionId)) return;
  try {
    rmSync(scratchDirFor(sessionId, baseDir), { recursive: true, force: true });
  } catch {}
}

export function cleanupOldScratchDirs(
  nowMs: number = Date.now(),
  baseDir: string = scratchBaseDir(),
): { removed: number; kept: number } {
  let entries: string[];
  try {
    entries = readdirSync(baseDir);
  } catch {
    return { removed: 0, kept: 0 };
  }
  let removed = 0;
  let kept = 0;
  for (const entry of entries) {
    let st;
    try {
      st = lstatSync(join(baseDir, entry));
    } catch {
      continue;
    }
    if (!st.isDirectory() || st.isSymbolicLink()) {
      kept += 1;
      continue;
    }
    if (nowMs - st.mtimeMs < SCRATCH_TTL_MS) {
      kept += 1;
      continue;
    }
    try {
      rmSync(join(baseDir, entry), { recursive: true, force: true });
      removed += 1;
    } catch {
      kept += 1;
    }
  }
  return { removed, kept };
}
