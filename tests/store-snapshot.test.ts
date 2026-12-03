import { describe, test, expect } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { parseTree } from "../src/core/store/tree.ts";
import { hasObject, readObject } from "../src/core/store/packs.ts";
import { containsSecretValue, sha256Hex } from "../src/core/state-dir.ts";
import { openStatCache } from "../src/core/store/stat-cache.ts";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
}

function past(): Date {
  return new Date(Date.now() - 30_000);
}

function touchPast(path: string): void {
  const d = past();
  utimesSync(path, d, d);
}

const SECRET_TEXT = `deploy token ${["sk", "abcdefgh1234567890"].join("-")} end`;

describe("store snapshot", () => {
  test("full snapshot of fixture", () => {
    expect(containsSecretValue(SECRET_TEXT)).toBe(true);
    const root = tempDir("lma-snap-root-");
    const state = tempDir("lma-snap-state-");
    try {
      mkdirSync(join(root, ".git", "info"), { recursive: true });
      mkdirSync(join(root, "sub", "deep"), { recursive: true });
      mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
      mkdirSync(join(root, "dist"), { recursive: true });
      mkdirSync(join(root, "ignoredir"), { recursive: true });
      writeFileSync(join(root, ".gitignore"), "ignored.txt\nignoredir/\n", "utf8");
      writeFileSync(join(root, "a.txt"), "hello", "utf8");
      writeFileSync(join(root, "empty.txt"), "", "utf8");
      writeFileSync(join(root, "bin.dat"), Buffer.from([0, 1, 2, 0, 65, 66, 255, 0]));
      writeFileSync(join(root, "sub", "nested.txt"), "nested", "utf8");
      writeFileSync(join(root, "sub", "deep", "deep.txt"), "deep", "utf8");
      writeFileSync(join(root, "node_modules", "pkg", "index.js"), "skip me", "utf8");
      writeFileSync(join(root, "dist", "bundle.js"), "skip me", "utf8");
      writeFileSync(join(root, "ignored.txt"), "you do not see me", "utf8");
      writeFileSync(join(root, "ignoredir", "inner.txt"), "hidden", "utf8");
      writeFileSync(join(root, "secret.txt"), SECRET_TEXT, "utf8");
      writeFileSync(join(root, "big.bin"), Buffer.alloc(11 * 1024 * 1024, 97));
      const files = [
        ".gitignore",
        "a.txt",
        "empty.txt",
        "bin.dat",
        join("sub", "nested.txt"),
        join("sub", "deep", "deep.txt"),
        "ignored.txt",
        join("ignoredir", "inner.txt"),
        "secret.txt",
      ];
      for (const f of files) touchPast(join(root, f));
      let linkOk = true;
      try {
        symlinkSync(join(root, "a.txt"), join(root, "link.txt"));
      } catch {
        linkOk = false;
      }
      const res = snapshotWorkspace({ rootReal: root, stateDir: state });
      const rootEntries = parseTree(readObject(state, res.treeRef).data);
      const byName = new Map(rootEntries.map((e) => [e.name, e]));
      expect(byName.has(".git")).toBe(false);
      expect(byName.has("node_modules")).toBe(false);
      expect(byName.has("dist")).toBe(false);
      expect(byName.get("ignored.txt")?.kind).toBe("x");
      expect(byName.get("ignoredir")?.kind).toBe("x");
      expect(byName.get("secret.txt")?.kind).toBe("s");
      expect(byName.get("big.bin")?.kind).toBe("x");
      expect(byName.get("a.txt")).toMatchObject({ kind: "f", size: 5 });
      expect(byName.get("empty.txt")).toMatchObject({ kind: "f", size: 0 });
      expect(byName.get("bin.dat")?.kind).toBe("f");
      expect(byName.get("sub")?.kind).toBe("t");
      if (linkOk) {
        expect(res.stats.links).toBeGreaterThanOrEqual(1);
        expect(byName.has("link.txt")).toBe(false);
      }
      expect(res.stats.large).toBe(1);
      expect(res.skipped.large).toContain("big.bin");
      expect(res.stats.secret).toBe(1);
      expect(res.skipped.secret).toContain("secret.txt");
      const secretHash = sha256Hex(Buffer.from(SECRET_TEXT, "utf8"));
      expect(hasObject(state, secretHash)).toBe(false);
      expect(() => readObject(state, secretHash)).toThrow();
      const binHash = byName.get("bin.dat")?.hash!;
      expect(readObject(state, binHash).data).toEqual(
        Buffer.from([0, 1, 2, 0, 65, 66, 255, 0]),
      );
      expect(readObject(state, byName.get("empty.txt")?.hash!).data.length).toBe(0);
    } finally {
      cleanup(root, state);
    }
  });

  test("outside a git repo .gitignore has no effect", () => {
    const root = tempDir("lma-snap-nogit-");
    const state = tempDir("lma-snap-nogit-state-");
    try {
      writeFileSync(join(root, ".gitignore"), "foo.txt\n", "utf8");
      writeFileSync(join(root, "foo.txt"), "visible", "utf8");
      expect(existsSync(join(root, ".git"))).toBe(false);
      const res = snapshotWorkspace({ rootReal: root, stateDir: state });
      const entries = parseTree(readObject(state, res.treeRef).data);
      const foo = entries.find((e) => e.name === "foo.txt");
      expect(foo?.kind).toBe("f");
      expect(res.stats.ignored).toBe(0);
    } finally {
      cleanup(root, state);
    }
  });

  test("second snapshot rehashes nothing; editing 3 files rehashes exactly those", () => {
    const root = tempDir("lma-snap-incr-");
    const state = tempDir("lma-snap-incr-state-");
    try {
      mkdirSync(join(root, "sub"), { recursive: true });
      const paths = ["a.txt", "b.txt", "c.txt", "d.txt", join("sub", "e.txt")];
      for (const p of paths) {
        writeFileSync(join(root, p), `v1-${p}`, "utf8");
        touchPast(join(root, p));
      }
      const first = snapshotWorkspace({ rootReal: root, stateDir: state });
      const second = snapshotWorkspace({ rootReal: root, stateDir: state });
      expect(second.treeRef).toBe(first.treeRef);
      expect(second.stats.hashed).toBe(0);
      const edited = ["a.txt", "c.txt", join("sub", "e.txt")];
      for (const p of edited) writeFileSync(join(root, p), `v2-${p}-${Date.now()}`, "utf8");
      const future = new Date(Date.now() + 5000);
      for (const p of edited) utimesSync(join(root, p), future, future);
      const third = snapshotWorkspace({ rootReal: root, stateDir: state });
      expect(third.treeRef).not.toBe(first.treeRef);
      expect(third.stats.hashed).toBe(3);
    } finally {
      cleanup(root, state);
    }
  });

  test("racy mtime forces rehash even when size/mtime/ino match", () => {
    const root = tempDir("lma-snap-racy-");
    const state = tempDir("lma-snap-racy-state-");
    try {
      writeFileSync(join(root, "steady.txt"), "steady-content", "utf8");
      writeFileSync(join(root, "racy.txt"), "racy-content", "utf8");
      touchPast(join(root, "steady.txt"));
      const future = new Date(Date.now() + 30_000);
      utimesSync(join(root, "racy.txt"), future, future);
      const a = snapshotWorkspace({ rootReal: root, stateDir: state });
      const cache = openStatCache(state, root);
      const last = cache.lastStartMs();
      cache.close();
      expect(last).toBeGreaterThan(0);
      const b = snapshotWorkspace({ rootReal: root, stateDir: state });
      expect(b.treeRef).toBe(a.treeRef);
      expect(b.stats.hashed).toBe(1);
    } finally {
      cleanup(root, state);
    }
  });

  test("every f hash reads back and matches file bytes", () => {
    const root = tempDir("lma-snap-verify-");
    const state = tempDir("lma-snap-verify-state-");
    try {
      mkdirSync(join(root, "sub"), { recursive: true });
      writeFileSync(join(root, "x.txt"), "xyz", "utf8");
      writeFileSync(join(root, "sub", "y.txt"), "12345", "utf8");
      const res = snapshotWorkspace({ rootReal: root, stateDir: state });
      const check = (treeHash: string, dirRel: string): void => {
        const entries = parseTree(readObject(state, treeHash).data);
        for (const e of entries) {
          const rel = dirRel === "" ? e.name : `${dirRel}/${e.name}`;
          if (e.kind === "t") check(e.hash!, rel);
          else if (e.kind === "f") {
            const data = readObject(state, e.hash!).data;
            expect(Buffer.compare(data, readFileSync(join(root, rel)))).toBe(0);
            expect(data.length).toBe(e.size!);
          }
        }
      };
      check(res.treeRef, "");
    } finally {
      cleanup(root, state);
    }
  });
});
