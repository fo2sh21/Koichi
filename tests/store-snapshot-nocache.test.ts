import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../src/core/state-dir.ts";
import { readObject } from "../src/core/store/packs.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { parseTree } from "../src/core/store/tree.ts";

function past(): Date {
  return new Date(Date.now() - 30_000);
}

describe("store snapshot nocache", () => {
  test("a same-length rewrite with a reset mtime is seen with or without noCache", () => {
    const root = mkdtempSync(join(tmpdir(), "lma-snapnocache-root-"));
    const state = mkdtempSync(join(tmpdir(), "lma-snapnocache-state-"));
    try {
      writeFileSync(join(root, "f.txt"), "abcd");
      const old = past();
      utimesSync(join(root, "f.txt"), old, old);
      const r1 = snapshotWorkspace({ rootReal: root, stateDir: state });
      const st = statSync(join(root, "f.txt"));
      writeFileSync(join(root, "f.txt"), "efgh");
      utimesSync(join(root, "f.txt"), st.atime, st.mtime);
      const r2 = snapshotWorkspace({ rootReal: root, stateDir: state });
      expect(r2.treeRef).not.toBe(r1.treeRef);
      const r3 = snapshotWorkspace({ rootReal: root, stateDir: state, noCache: true });
      expect(r3.treeRef).not.toBe(r1.treeRef);
      const entries = parseTree(readObject(state, r3.treeRef).data);
      const f = entries.find((e) => e.name === "f.txt")!;
      expect(f.kind).toBe("f");
      expect(f.hash).toBe(sha256Hex("efgh"));
      expect(readObject(state, f.hash!).data.toString("utf8")).toBe("efgh");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(state, { recursive: true, force: true });
    }
  });
});
