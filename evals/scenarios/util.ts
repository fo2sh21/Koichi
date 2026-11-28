import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export interface ShResult {
  exit: number;
  stdout: string;
  stderr: string;
}

export function sh(cmd: string[], cwd: string, timeoutMs = 30000): ShResult {
  try {
    const p = Bun.spawnSync(cmd, { cwd, timeout: timeoutMs });
    return {
      exit: p.exitCode ?? 1,
      stdout: p.stdout.toString(),
      stderr: p.stderr.toString(),
    };
  } catch (err) {
    return { exit: 1, stdout: "", stderr: String(err) };
  }
}

export function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

export function readBytes(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

export function seedPath(checkFileDir: string, ...rest: string[]): string {
  return join(checkFileDir, "seed", ...rest);
}

export function listFilesRecursive(dir: string, base = dir): string[] {
  const out: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e === ".git") continue;
    const full = join(dir, e);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) out.push(...listFilesRecursive(full, base));
    else out.push(full.slice(base.length + 1));
  }
  return out.sort();
}

export function sameBytes(a: Buffer | null, b: Buffer | null): boolean {
  if (a === null || b === null) return a === b;
  return a.equals(b);
}
