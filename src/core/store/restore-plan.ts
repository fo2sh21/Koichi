import { readObject } from "./packs.ts";
import { gitDirName, windowsUnsafeName } from "./restore-paths.ts";
import { parseTree, type TreeEntry } from "./tree.ts";

export type RestoreOp =
  | { kind: "write"; path: string; before: string | null; after: string }
  | { kind: "delete"; path: string; before: string }
  | { kind: "rename"; from: string; path: string; before: string; after: string };

export interface RestorePlan {
  ops: RestoreOp[];
  notRestored: string[];
}

function readEntries(stateDir: string, hash: string): TreeEntry[] {
  const obj = readObject(stateDir, hash);
  if (obj.kind !== "tree") {
    throw new Error(`object is not a tree: ${hash}`);
  }
  return parseTree(obj.data);
}

function depthOf(rel: string): number {
  return rel.split("/").length;
}

function comparePath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function planRestore(
  stateDir: string,
  nowTree: string,
  targetTree: string,
  opts: { caseInsensitive: boolean; windowsNames?: boolean },
): RestorePlan {
  const windowsNames = opts.windowsNames ?? process.platform === "win32";
  const deletes: { kind: "delete"; path: string; before: string }[] = [];
  const writes: { kind: "write"; path: string; before: string | null; after: string }[] = [];
  const renames: { kind: "rename"; from: string; path: string; before: string; after: string }[] = [];
  const notRestored: string[] = [];
  if (nowTree === targetTree) {
    return { ops: [], notRestored: [] };
  }

  const blockedNames = (entries: readonly TreeEntry[], prefix: string): Set<string> => {
    const out = new Set<string>();
    const byLower = new Map<string, string>();
    for (const e of entries) {
      if (gitDirName(e.name) || (windowsNames && windowsUnsafeName(e.name))) out.add(e.name);
      if (!opts.caseInsensitive) continue;
      const k = e.name.toLowerCase();
      const prev = byLower.get(k);
      if (prev === undefined) byLower.set(k, e.name);
      else out.add(prev).add(e.name);
    }
    for (const n of out) notRestored.push(prefix === "" ? n : `${prefix}/${n}`);
    return out;
  };

  const collectSide = (treeHash: string, base: string, side: "now" | "target"): void => {
    const stack: { hash: string; prefix: string }[] = [{ hash: treeHash, prefix: base }];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      const entries = readEntries(stateDir, cur.hash);
      const blocked = side === "target" ? blockedNames(entries, cur.prefix) : new Set<string>();
      for (const e of entries) {
        if (blocked.has(e.name)) continue;
        const rel = cur.prefix === "" ? e.name : `${cur.prefix}/${e.name}`;
        if (e.kind === "f") {
          if (side === "now") {
            deletes.push({ kind: "delete", path: rel, before: e.hash! });
          } else {
            writes.push({ kind: "write", path: rel, before: null, after: e.hash! });
          }
        } else if (e.kind === "t") {
          stack.push({ hash: e.hash!, prefix: rel });
        } else {
          notRestored.push(rel);
        }
      }
    }
  };

  const compareLevel = (nowEntries: readonly TreeEntry[], targetEntries: readonly TreeEntry[], prefix: string): void => {
    const targetByName = new Map(targetEntries.map((e) => [e.name, e]));
    const nowNames = new Set(nowEntries.map((e) => e.name));
    const blocked = blockedNames(targetEntries, prefix);
    const blockedLower = new Set([...blocked].map((n) => n.toLowerCase()));
    for (const n of nowEntries) {
      if (blocked.has(n.name) || (opts.caseInsensitive && blockedLower.has(n.name.toLowerCase()))) continue;
      const t = targetByName.get(n.name);
      const rel = prefix === "" ? n.name : `${prefix}/${n.name}`;
      if (t === undefined) {
        if (n.kind === "f") {
          deletes.push({ kind: "delete", path: rel, before: n.hash! });
        } else if (n.kind === "t") {
          collectSide(n.hash!, rel, "now");
        } else {
          notRestored.push(rel);
        }
        continue;
      }
      if (n.kind === "t" && t.kind === "t") {
        if (n.hash !== t.hash) {
          compareLevel(readEntries(stateDir, n.hash!), readEntries(stateDir, t.hash!), rel);
        }
        continue;
      }
      if (n.kind === "f" && t.kind === "f") {
        if (n.hash !== t.hash) {
          writes.push({ kind: "write", path: rel, before: n.hash!, after: t.hash! });
        }
        continue;
      }
      if (n.kind === "s" || n.kind === "x" || t.kind === "s" || t.kind === "x") {
        if (n.kind !== t.kind) {
          notRestored.push(rel);
        }
        continue;
      }
      if (n.kind === "t" && t.kind === "f") {
        collectSide(n.hash!, rel, "now");
        writes.push({ kind: "write", path: rel, before: null, after: t.hash! });
        continue;
      }
      deletes.push({ kind: "delete", path: rel, before: n.hash! });
      collectSide(t.hash!, rel, "target");
    }
    for (const t of targetEntries) {
      if (nowNames.has(t.name) || blocked.has(t.name)) continue;
      const rel = prefix === "" ? t.name : `${prefix}/${t.name}`;
      if (t.kind === "f") {
        writes.push({ kind: "write", path: rel, before: null, after: t.hash! });
      } else if (t.kind === "t") {
        collectSide(t.hash!, rel, "target");
      } else {
        notRestored.push(rel);
      }
    }
  };

  compareLevel(readEntries(stateDir, nowTree), readEntries(stateDir, targetTree), "");

  deletes.sort((a, b) => depthOf(b.path) - depthOf(a.path) || comparePath(a.path, b.path));
  writes.sort((a, b) => depthOf(a.path) - depthOf(b.path) || comparePath(a.path, b.path));

  let finalDeletes = deletes;
  let finalWrites = writes;
  if (opts.caseInsensitive) {
    const delByLower = new Map<string, number[]>();
    deletes.forEach((d, i) => {
      const k = d.path.toLowerCase();
      const arr = delByLower.get(k);
      if (arr) arr.push(i);
      else delByLower.set(k, [i]);
    });
    const writeByLower = new Map<string, number[]>();
    writes.forEach((w, i) => {
      const k = w.path.toLowerCase();
      const arr = writeByLower.get(k);
      if (arr) arr.push(i);
      else writeByLower.set(k, [i]);
    });
    const usedDel = new Set<number>();
    const usedWrite = new Set<number>();
    for (const [k, di] of delByLower) {
      const wi = writeByLower.get(k);
      if (!wi) continue;
      const ds = [...di].sort((a, b) => comparePath(deletes[a].path, deletes[b].path));
      const ws = [...wi].sort((a, b) => comparePath(writes[a].path, writes[b].path));
      const n = Math.min(ds.length, ws.length);
      for (let j = 0; j < n; j++) {
        const d = deletes[ds[j]];
        const w = writes[ws[j]];
        if (d.path === w.path) continue;
        usedDel.add(ds[j]);
        usedWrite.add(ws[j]);
        renames.push({ kind: "rename", from: d.path, path: w.path, before: d.before, after: w.after });
      }
    }
    if (usedDel.size > 0) {
      finalDeletes = deletes.filter((_, i) => !usedDel.has(i));
      finalWrites = writes.filter((_, i) => !usedWrite.has(i));
    }
  }
  renames.sort((a, b) => comparePath(a.path, b.path) || comparePath(a.from, b.from));

  const seen = new Set<string>();
  const cleanNotRestored: string[] = [];
  for (const p of notRestored) {
    if (!seen.has(p)) {
      seen.add(p);
      cleanNotRestored.push(p);
    }
  }
  cleanNotRestored.sort(comparePath);

  return {
    ops: [...finalDeletes, ...renames, ...finalWrites],
    notRestored: cleanNotRestored.slice(0, 200),
  };
}

export function withoutPaths(plan: RestorePlan, keep: readonly string[]): RestorePlan {
  if (keep.length === 0) return plan;
  const skip = new Set(keep);
  const ops = plan.ops.filter((op) => !skip.has(op.path) && !(op.kind === "rename" && skip.has(op.from)));
  const notRestored = [...new Set([...plan.notRestored, ...keep])].sort(comparePath).slice(0, 200);
  return { ops, notRestored };
}
