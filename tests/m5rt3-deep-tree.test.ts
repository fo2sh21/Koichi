import { expect, test } from "bun:test";
import { sha256Hex } from "../src/core/state-dir.ts";
import type { PackObject } from "../src/core/store/packs.ts";
import { encodeTree } from "../src/core/store/tree.ts";
import { assertTreeDepth, MAX_TREE_DEPTH } from "../src/runtime/bundle/tree-depth.ts";

function chain(depth: number): Map<string, PackObject> {
  const objs = new Map<string, PackObject>();
  const empty = encodeTree([]);
  let child = sha256Hex(empty);
  objs.set(child, { hash: child, kind: "tree", data: empty });
  for (let i = 0; i < depth; i++) {
    const data = encodeTree([{ kind: "t", name: "d", hash: child, size: null }]);
    child = sha256Hex(data);
    objs.set(child, { hash: child, kind: "tree", data });
  }
  return objs;
}

test("m5 rt3 #197: bundle import refuses a hostile deep tree chain instead of overflowing the stack later", () => {
  expect(() => assertTreeDepth(chain(60000))).toThrow(/nested deeper than 2048 levels/);
});

test("m5 rt3 #197: a tree at the depth limit is accepted", () => {
  expect(() => assertTreeDepth(chain(MAX_TREE_DEPTH - 1))).not.toThrow();
  expect(() => assertTreeDepth(chain(MAX_TREE_DEPTH))).toThrow(/nested deeper/);
});
