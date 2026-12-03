import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStatCache } from "../src/core/store/stat-cache.ts";

describe("stat cache", () => {
  test("two handles on one root can both commit", () => {
    const state = mkdtempSync(join(tmpdir(), "lma-statcache-"));
    const root = mkdtempSync(join(tmpdir(), "lma-statcache-root-"));
    const a = openStatCache(state, root);
    const b = openStatCache(state, root);
    try {
      const file = { size: 1, mtimeMs: 1, ino: "1", hash: "a".repeat(64), secret: false };
      a.commitDir("", new Map([["x", file]]), "b".repeat(64));
      b.commitDir("d", new Map([["y", file]]), "c".repeat(64));
      a.finish(10);
      expect(b.lastStartMs()).toBe(10);
      expect(b.dirTree("")).toBe("b".repeat(64));
      expect(a.dirFiles("d").get("y")?.hash).toBe("a".repeat(64));
    } finally {
      a.close();
      b.close();
      rmSync(state, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a never-finished cache reports lastStartMs 0", () => {
    const state = mkdtempSync(join(tmpdir(), "lma-statcache-"));
    const c = openStatCache(state, "/nowhere");
    try {
      expect(c.lastStartMs()).toBe(0);
      expect(c.dirTree("")).toBeUndefined();
    } finally {
      c.close();
      rmSync(state, { recursive: true, force: true });
    }
  });
});
