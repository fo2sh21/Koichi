import type { PackObject } from "../../core/store/packs.ts";
import { parseTree } from "../../core/store/tree.ts";

export const MAX_TREE_DEPTH = 2048;

export function assertTreeDepth(objects: ReadonlyMap<string, PackObject>, max = MAX_TREE_DEPTH): void {
  const kids = (h: string): string[] => {
    const o = objects.get(h);
    if (!o || o.kind !== "tree") return [];
    return parseTree(o.data).flatMap((e) => (e.kind === "t" && e.hash !== null ? [e.hash] : []));
  };
  const tooDeep = (): Error => new Error(`bundle tree is nested deeper than ${max} levels`);
  const memo = new Map<string, number>();
  for (const [hash, o] of objects) {
    if (o.kind !== "tree" || memo.has(hash)) continue;
    const stack = [{ h: hash, k: kids(hash), i: 0, d: 1 }];
    while (stack.length > 0) {
      const f = stack[stack.length - 1]!;
      if (f.i < f.k.length) {
        const c = f.k[f.i++]!;
        const known = memo.get(c);
        if (known !== undefined) {
          f.d = Math.max(f.d, known + 1);
          if (f.d > max) throw tooDeep();
          continue;
        }
        if (stack.length >= max) throw tooDeep();
        stack.push({ h: c, k: kids(c), i: 0, d: 1 });
        continue;
      }
      memo.set(f.h, f.d);
      stack.pop();
      const p = stack[stack.length - 1];
      if (p) {
        p.d = Math.max(p.d, f.d + 1);
        if (p.d > max) throw tooDeep();
      }
    }
  }
}
