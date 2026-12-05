import { lstatSync, mkdirSync, readdirSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readBlob } from "../core/state-dir.ts";
import { defaultReadTreeEntries } from "../core/store/diff.ts";

export const DEPENDENCY_DIRS: readonly string[] = ["node_modules", ".venv", "venv"];

export interface Materialized {
  dir: string;
  links: string[];
  notMaterialized: string[];
}

function unlinkLink(p: string): void {
  try {
    unlinkSync(p);
  } catch {
    rmdirSync(p);
  }
}

function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function unlinkAllLinks(dir: string): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const p = join(dir, name);
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) unlinkLink(p);
    else if (st.isDirectory()) unlinkAllLinks(p);
  }
}

export function removeScratch(dir: string, links: readonly string[] = []): void {
  for (const l of links) if (isLink(l)) unlinkLink(l);
  unlinkAllLinks(dir);
  rmSync(dir, { recursive: true, force: true });
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function sweepStaleScratch(parent: string): string[] {
  const removed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return removed;
  }
  for (const name of names) {
    const pid = Number(name.split("-")[0]);
    if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && pidAlive(pid)) continue;
    if (pid === process.pid) continue;
    removeScratch(join(parent, name));
    removed.push(name);
  }
  return removed;
}

export function materializeTree(stateDir: string, treeRef: string, dir: string, projectRootReal: string): Materialized {
  const read = defaultReadTreeEntries(stateDir);
  const links: string[] = [];
  const notMaterialized: string[] = [];
  mkdirSync(dir, { recursive: true });
  const linkDeps = (rel: string, target: string, taken: ReadonlySet<string>): void => {
    for (const dep of DEPENDENCY_DIRS) {
      if (taken.has(dep.toLowerCase())) continue;
      const src = join(projectRootReal, ...(rel === "" ? [] : rel.split("/")), dep);
      try {
        const st = lstatSync(src);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
      } catch {
        continue;
      }
      const at = join(target, dep);
      symlinkSync(src, at, "junction");
      links.push(at);
    }
  };
  const walk = (hash: string, rel: string, target: string): void => {
    const entries = read(hash);
    linkDeps(rel, target, new Set(entries.map((e) => e.name.toLowerCase())));
    for (const e of entries) {
      const childRel = rel === "" ? e.name : `${rel}/${e.name}`;
      const at = join(target, e.name);
      if (e.kind === "t" && e.hash !== null) {
        mkdirSync(at, { recursive: true });
        walk(e.hash, childRel, at);
      } else if (e.kind === "f" && e.hash !== null) {
        writeFileSync(at, readBlob(stateDir, e.hash));
      } else {
        notMaterialized.push(childRel);
      }
    }
  };
  try {
    walk(treeRef, "", dir);
  } catch (e) {
    removeScratch(dir, links);
    throw e;
  }
  return { dir, links, notMaterialized };
}
