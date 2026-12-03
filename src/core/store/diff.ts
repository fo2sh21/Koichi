import { readObject } from "./packs.ts";
import { parseTree, type TreeEntry } from "./tree.ts";

export interface TreeFileState {
  kind: "f" | "s";
  hash: string | null;
  size: number | null;
}

export interface TreeChange {
  rel: string;
  before: TreeFileState | null;
  after: TreeFileState | null;
}

export interface TreeFile {
  rel: string;
  hash: string;
  size: number;
}

export type ReadTreeEntries = (hash: string) => TreeEntry[];

function fileState(entry: TreeEntry): TreeFileState {
  if (entry.kind !== "f" && entry.kind !== "s") {
    throw new Error(`not a file entry: ${JSON.stringify(entry.name)}`);
  }
  return { kind: entry.kind, hash: entry.hash, size: entry.size };
}

function checkFileFields(entry: TreeEntry): { hash: string; size: number } {
  if (entry.kind !== "f" || entry.hash === null || entry.size === null) {
    throw new Error(`file entry missing hash or size: ${JSON.stringify(entry.name)}`);
  }
  return { hash: entry.hash, size: entry.size };
}

export function defaultReadTreeEntries(stateDir: string | undefined): ReadTreeEntries {
  return (hash: string) => {
    const obj = readObject(stateDir, hash);
    if (obj.kind !== "tree") {
      throw new Error(`object is not a tree: ${hash}`);
    }
    return parseTree(obj.data);
  };
}

function collectSide(
  read: ReadTreeEntries,
  hash: string,
  rel: string,
  toBefore: boolean,
  out: TreeChange[],
): void {
  for (const entry of read(hash)) {
    const entryRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
    if (entry.kind === "f" || entry.kind === "s") {
      const state = fileState(entry);
      out.push(toBefore ? { rel: entryRel, before: state, after: null } : { rel: entryRel, before: null, after: state });
    } else if (entry.kind === "t" && entry.hash !== null) {
      collectSide(read, entry.hash, entryRel, toBefore, out);
    }
  }
}

function compareLevel(
  read: ReadTreeEntries,
  before: readonly TreeEntry[],
  after: readonly TreeEntry[],
  prefix: string,
  out: TreeChange[],
): void {
  const afterByName = new Map(after.map((e) => [e.name, e]));
  const seen = new Set<string>();
  const visit = (name: string, b: TreeEntry | undefined, a: TreeEntry | undefined): void => {
    const rel = prefix === "" ? name : `${prefix}/${name}`;
    if (!b) {
      if (!a) return;
      if (a.kind === "f" || a.kind === "s") {
        out.push({ rel, before: null, after: fileState(a) });
      } else if (a.kind === "t" && a.hash !== null) {
        collectSide(read, a.hash, rel, false, out);
      }
      return;
    }
    if (!a) {
      if (b.kind === "f" || b.kind === "s") {
        out.push({ rel, before: fileState(b), after: null });
      } else if (b.kind === "t" && b.hash !== null) {
        collectSide(read, b.hash, rel, true, out);
      }
      return;
    }
    if (b.kind === a.kind) {
      if (b.kind === "f") {
        if (b.hash !== a.hash) {
          out.push({ rel, before: fileState(b), after: fileState(a) });
        }
      } else if (b.kind === "s") {
        return;
      } else if (b.kind === "t") {
        if (b.hash !== a.hash && b.hash !== null && a.hash !== null) {
          compareLevel(read, read(b.hash), read(a.hash), rel, out);
        }
      }
      return;
    }
    const bx = b.kind === "x" ? null : b;
    const ax = a.kind === "x" ? null : a;
    if (!bx || !ax) {
      const present = (bx ?? ax)!;
      const toBefore = ax === null || ax === undefined;
      if (present.kind === "f" || present.kind === "s") {
        const state = fileState(present);
        out.push(toBefore ? { rel, before: state, after: null } : { rel, before: null, after: state });
      } else if (present.kind === "t" && present.hash !== null) {
        collectSide(read, present.hash, rel, toBefore, out);
      }
      return;
    }
    if ((bx.kind === "t" || ax.kind === "t") && bx.kind !== ax.kind) {
      const treeSide = bx.kind === "t" ? bx : ax;
      const fileSide = bx.kind === "t" ? ax : bx;
      const treeIsBefore = treeSide === bx;
      const state = fileState(fileSide);
      if (treeSide.hash !== null) {
        collectSide(read, treeSide.hash, rel, treeIsBefore, out);
      }
      out.push(treeIsBefore ? { rel, before: null, after: state } : { rel, before: state, after: null });
      return;
    }
    out.push({ rel, before: fileState(bx), after: fileState(ax) });
  };
  for (const b of before) {
    seen.add(b.name);
    visit(b.name, b, afterByName.get(b.name));
  }
  for (const a of after) {
    if (!seen.has(a.name)) visit(a.name, undefined, a);
  }
}

export function diffTrees(stateDir: string | undefined, aTree: string, bTree: string): TreeChange[] {
  if (aTree === bTree) return [];
  const read = defaultReadTreeEntries(stateDir);
  const out: TreeChange[] = [];
  compareLevel(read, read(aTree), read(bTree), "", out);
  out.sort((x, y) => (x.rel < y.rel ? -1 : x.rel > y.rel ? 1 : 0));
  return out;
}

export function listTreeFiles(stateDir: string | undefined, treeRef: string): TreeFile[] {
  const read = defaultReadTreeEntries(stateDir);
  const out: TreeFile[] = [];
  const walk = (hash: string, prefix: string): void => {
    for (const entry of read(hash)) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.kind === "f") {
        const fields = checkFileFields(entry);
        out.push({ rel, hash: fields.hash, size: fields.size });
      } else if (entry.kind === "t" && entry.hash !== null) {
        walk(entry.hash, rel);
      }
    }
  };
  walk(treeRef, "");
  out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return out;
}
