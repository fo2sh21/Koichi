import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { canonicalFloorChecker } from "../tools/path-policy.ts";
import { isIgnored, parseIgnore, type IgnoreLayer } from "./ignore.ts";
import { canonical, FLOOR_DIRS, langOf, type ListOpts } from "./listing.ts";

export function relOf(root: string, abs: string): string | null {
  const rel = relative(canonical(root), canonical(resolve(abs)));
  if (rel === "" || rel.startsWith("..") || resolve(rel) === rel) return null;
  return rel.split(sep).join("/");
}

export function eligibilityChecker(rootIn: string, opts: ListOpts): (rel: string) => string | null {
  const root = canonical(rootIn);
  const floor = canonicalFloorChecker(opts.stateDir, root);
  const layerCache = new Map<string, IgnoreLayer | null>();
  const layerAt = (dirRel: string): IgnoreLayer | null => {
    if (!layerCache.has(dirRel)) {
      const p = dirRel === "" ? join(root, ".gitignore") : join(root, dirRel, ".gitignore");
      layerCache.set(dirRel, existsSync(p) ? parseIgnore(dirRel, readFileSync(p, "utf8")) : null);
    }
    return layerCache.get(dirRel)!;
  };
  const exclude = join(root, ".git", "info", "exclude");
  const base: IgnoreLayer[] = existsSync(exclude) ? [parseIgnore("", readFileSync(exclude, "utf8"))] : [];
  return (rel) => {
    const lang = langOf(rel);
    if (!lang) return null;
    const parts = rel.split("/");
    const layers = [...base];
    for (let i = 0; i < parts.length; i++) {
      const sub = parts.slice(0, i + 1).join("/");
      const dirRel = parts.slice(0, i).join("/");
      const layer = layerAt(dirRel);
      if (layer) layers.push(layer);
      const abs = join(root, ...parts.slice(0, i + 1));
      if (FLOOR_DIRS.has(parts[i]!.toLowerCase()) || floor(abs)) return null;
      try {
        if (lstatSync(abs).isSymbolicLink()) return null;
      } catch {
        return null;
      }
      if (isIgnored(layers, sub, i < parts.length - 1)) return null;
    }
    return lang;
  };
}
