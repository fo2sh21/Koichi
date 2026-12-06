import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { APP_DIR, LEGACY_APP_DIRS } from "../app-name.ts";
import { canonicalFloorChecker, matchesSelfConfigPathSuffix } from "../../tools/path-policy.ts";
import { containedIn } from "../../tools/paths.ts";
import { isIgnored, parseIgnore, type IgnoreLayer } from "../../index/ignore.ts";

export const SKIP_DIRS: ReadonlySet<string> = new Set(
  [
    ".git",
    "node_modules",
    "dist",
    "build",
    "out",
    "target",
    ".venv",
    "venv",
    "__pycache__",
    ".next",
    ".turbo",
    "coverage",
    APP_DIR,
    ...LEGACY_APP_DIRS,
  ].map((s) => s.toLowerCase()),
);

export interface SnapshotScope {
  rootReal: string;
  cacheVariant: string;
  isFloor(abs: string): boolean;
  layersFor(dirRel: string, parent: readonly IgnoreLayer[], dirAbs: string): IgnoreLayer[];
  ignored(layers: readonly IgnoreLayer[], rel: string, isDir: boolean): boolean;
}

export function snapshotScope(
  rootReal: string,
  stateDir: string,
  harnessRoot: string | undefined,
): SnapshotScope {
  const floor = canonicalFloorChecker(stateDir, rootReal);
  let harnessRootReal: string | undefined;
  if (harnessRoot !== undefined) {
    try {
      harnessRootReal = realpathSync(harnessRoot);
    } catch {
      harnessRootReal = resolve(harnessRoot);
    }
  }
  let isGit = false;
  try {
    isGit = existsSync(join(rootReal, ".git"));
  } catch {
    isGit = false;
  }
  let rootExclude: IgnoreLayer | null = null;
  if (isGit) {
    try {
      const excludePath = join(rootReal, ".git", "info", "exclude");
      if (existsSync(excludePath)) {
        rootExclude = parseIgnore("", readFileSync(excludePath, "utf8"));
      }
    } catch {
      rootExclude = null;
    }
  }

  return {
    rootReal,
    cacheVariant: harnessRootReal !== undefined && containedIn(rootReal, harnessRootReal) ? harnessRootReal : "",
    isFloor(abs: string): boolean {
      if (floor(abs)) return true;
      if (harnessRootReal !== undefined && containedIn(harnessRootReal, abs)) return true;
      return matchesSelfConfigPathSuffix(abs);
    },
    layersFor(dirRel: string, parent: readonly IgnoreLayer[], dirAbs: string): IgnoreLayer[] {
      if (!isGit) return [...parent];
      let out = [...parent];
      if (dirRel === "" && rootExclude !== null) out = [...out, rootExclude];
      let layer: IgnoreLayer | null = null;
      try {
        const giPath = join(dirAbs, ".gitignore");
        if (existsSync(giPath)) {
          layer = parseIgnore(dirRel, readFileSync(giPath, "utf8"));
        }
      } catch {
        layer = null;
      }
      if (layer === null) return out;
      return [...out, layer];
    },
    ignored(layers: readonly IgnoreLayer[], rel: string, isDir: boolean): boolean {
      if (!isGit) return false;
      return isIgnored(layers, rel, isDir);
    },
  };
}
