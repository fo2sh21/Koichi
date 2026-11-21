import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

const SAFE_RUN_ID = /^[A-Za-z0-9._-]{1,128}$/;

export function planDir(stateDir: string, runId: string): string {
  return join(stateDir, "plans", runId);
}

export function ensurePlanDir(stateDir: string, runId: string): void {
  if (!SAFE_RUN_ID.test(runId)) return;
  let cur = stateDir;
  for (const part of ["plans", runId, "scratch"]) {
    cur = join(cur, part);
    if (!existsSync(cur)) mkdirSync(cur, { mode: 0o700 });
    const st = lstatSync(cur);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`plan directory is not a regular directory: ${cur}`);
  }
}

export function planCarveRoot(stateDir: string | undefined, runId: string | undefined, args: unknown): string | undefined {
  if (!stateDir || !runId || !SAFE_RUN_ID.test(runId)) return undefined;
  const p = (args as { path?: unknown } | null)?.path;
  if (typeof p !== "string" || !isAbsolute(p)) return undefined;
  let root: string;
  try {
    root = realpathSync(planDir(stateDir, runId));
  } catch {
    return undefined;
  }
  const rel = relative(root, resolve(p));
  if (rel === "plan.md") return root;
  const parts = rel.split(/[\\/]/);
  if (isAbsolute(rel) || parts[0] !== "scratch" || parts.length < 2 || parts.includes("..")) return undefined;
  let cur = root;
  for (const part of parts) {
    cur = join(cur, part);
    if (!existsSync(cur)) break;
    if (lstatSync(cur).isSymbolicLink()) return undefined;
  }
  return root;
}
