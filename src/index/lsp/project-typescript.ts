import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { hashFile, MAX_PROJECT_FILE_BYTES } from "../../outside/files.ts";
import { type LspServerRow } from "./registry.ts";
import type { ResolvedServerOk } from "./resolve.ts";

export const MAX_PROJECT_PROGRAM_BYTES = MAX_PROJECT_FILE_BYTES * 2;

export function isTypeScriptRow(row: LspServerRow): boolean {
  return row.languages.some((lang) => lang.ext === "ts");
}

function realPath(path: string): string | null {
  let real: string;
  try {
    real = realpathSync.native(path);
  } catch {
    return null;
  }
  if (real.startsWith("\\\\")) return null;
  return real;
}

function packageJson(dir: string): Record<string, unknown> | null {
  const path = join(dir, "package.json");
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 1024 * 1024) return null;
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {}
  return null;
}

function majorOf(version: string): number | null {
  const match = /^v?(\d+)(?:\.|$)/.exec(version.trim());
  if (!match) return null;
  const major = Number(match[1]);
  return Number.isSafeInteger(major) ? major : null;
}

function findPlatformPackage(typescriptReal: string): string | null {
  const name = `typescript-${process.platform}-${process.arch}`;
  let dir = typescriptReal;
  for (;;) {
    const candidate = realPath(join(dir, "node_modules", "@typescript", name));
    if (candidate !== null) {
      try {
        if (statSync(candidate).isDirectory()) return candidate;
      } catch {}
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function findProjectTypeScript(projectRoot: string, row: LspServerRow): ResolvedServerOk | null {
  const typescriptReal = realPath(join(projectRoot, "node_modules", "typescript"));
  if (typescriptReal === null) return null;
  try {
    if (!statSync(typescriptReal).isDirectory()) return null;
  } catch {
    return null;
  }
  const pkg = packageJson(typescriptReal);
  if (pkg === null || pkg.name !== "typescript") return null;
  const version = typeof pkg.version === "string" ? pkg.version.trim() : "";
  const major = majorOf(version);
  if (major === null || major < 7) return null;

  const platformReal = findPlatformPackage(typescriptReal);
  if (platformReal === null) return null;
  const programName = process.platform === "win32" ? "tsc.exe" : "tsc";
  const program = realPath(join(platformReal, "lib", programName));
  if (program === null) return null;
  try {
    const stat = statSync(program);
    if (!stat.isFile() || stat.size > MAX_PROJECT_PROGRAM_BYTES) return null;
  } catch {
    return null;
  }
  return { ok: true, file: program, args: [...row.args], program, version, fromProject: true };
}

export function projectProgramDigest(program: string): string {
  return hashFile(program, MAX_PROJECT_PROGRAM_BYTES);
}
