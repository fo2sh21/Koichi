import { lstatSync, readdirSync, type Dirent } from "node:fs";
import { join } from "node:path";
import type { IgnoreLayer } from "../../index/ignore.ts";
import { SKIP_DIRS, type SnapshotScope } from "./scope.ts";
import { lstatMany, type FileStat } from "./stat-batch.ts";

export interface Prefetch {
  dirents: Map<string, Dirent[]>;
  layers: Map<string, IgnoreLayer[]>;
  stats: Map<string, FileStat | null>;
}

interface Pending {
  abs: string;
  rel: string;
  parent: readonly IgnoreLayer[];
}

function lstatOrNull(abs: string): FileStat | null {
  try {
    return lstatSync(abs);
  } catch {
    return null;
  }
}

export function prefetchTree(rootReal: string, scope: SnapshotScope): Prefetch {
  const pre: Prefetch = { dirents: new Map(), layers: new Map(), stats: new Map([[rootReal, lstatOrNull(rootReal)]]) };
  let level: Pending[] = [{ abs: rootReal, rel: "", parent: [] }];
  while (level.length > 0) {
    const listed: Array<{ dir: Pending; layers: IgnoreLayer[]; ents: Dirent[] }> = [];
    const paths: string[] = [];
    for (const dir of level) {
      const layers = scope.layersFor(dir.rel, dir.parent, dir.abs);
      pre.layers.set(dir.rel, layers);
      let ents: Dirent[];
      try {
        ents = readdirSync(dir.abs, { withFileTypes: true });
      } catch {
        continue;
      }
      pre.dirents.set(dir.abs, ents);
      listed.push({ dir, layers, ents });
      for (const e of ents) paths.push(join(dir.abs, e.name));
    }
    const rows = lstatMany(paths) ?? paths.map(lstatOrNull);
    for (let i = 0; i < paths.length; i++) pre.stats.set(paths[i]!, rows[i]!);
    const next: Pending[] = [];
    for (const { dir, layers, ents } of listed) {
      for (const e of ents) {
        if (!e.isDirectory() || SKIP_DIRS.has(e.name.toLowerCase())) continue;
        const abs = join(dir.abs, e.name);
        const st = pre.stats.get(abs);
        if (st === null || st === undefined || st.isSymbolicLink()) continue;
        const rel = dir.rel === "" ? e.name : `${dir.rel}/${e.name}`;
        if (scope.ignored(layers, rel, true)) continue;
        next.push({ abs, rel, parent: layers });
      }
    }
    level = next;
  }
  return pre;
}
