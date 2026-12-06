import { describe, test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SNAPSHOT_MAX_BYTES,
  hasObject,
  readObject,
  readPackTrailer,
  rebuildPackIndex,
  writePack,
  type PackObject,
} from "../src/core/store/packs.ts";
import { readBlob, sha256Hex, storeBlob } from "../src/core/state-dir.ts";
import { encodeTree } from "../src/core/store/tree.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "lma-packs-"));
}

function cleanup(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
}

function blob(data: string): PackObject {
  const buf = Buffer.from(data, "utf8");
  return { hash: sha256Hex(buf), kind: "blob", data: buf };
}

function treePack(): PackObject {
  const data = encodeTree([
    { kind: "f", name: "a.txt", hash: sha256Hex(Buffer.from("a")), size: 1 },
    { kind: "s", name: "s.env", hash: null, size: null },
  ]);
  return { hash: sha256Hex(data), kind: "tree", data };
}

function packFileIn(dir: string): string {
  const packsDir = join(dir, "objects", "packs");
  const names = readdirSync(packsDir).filter((f) => f.endsWith(".pack"));
  expect(names.length).toBe(1);
  return join(packsDir, names[0]);
}

describe("pack object store", () => {
  test("write and read back blobs and trees", () => {
    const dir = tempDir();
    try {
      const b1 = blob("hello");
      const b2 = blob("world");
      const t1 = treePack();
      const id1 = writePack(dir, "blob", [b1, b2]);
      expect(typeof id1).toBe("string");
      expect(id1).toMatch(/^[0-9a-f]{32}$/);
      const id2 = writePack(dir, "tree", [t1]);
      expect(typeof id2).toBe("string");
      expect(id1).not.toBe(id2);
      expect(hasObject(dir, b1.hash)).toBe(true);
      expect(hasObject(dir, b2.hash)).toBe(true);
      expect(hasObject(dir, t1.hash)).toBe(true);
      expect(hasObject(dir, sha256Hex(Buffer.from("missing")))).toBe(false);
      expect(readObject(dir, b1.hash)).toEqual({ kind: "blob", data: b1.data });
      expect(readObject(dir, b2.hash).data.toString("utf8")).toBe("world");
      expect(readObject(dir, t1.hash)).toEqual({ kind: "tree", data: t1.data });
    } finally {
      cleanup(dir);
    }
  });

  test("a second writePack of the same objects returns null, duplicates within a call are written once", () => {
    const dir = tempDir();
    try {
      const b1 = blob("dup");
      expect(writePack(dir, "blob", [b1, b1])).not.toBeNull();
      expect(writePack(dir, "blob", [b1])).toBeNull();
      expect(writePack(dir, "blob", [])).toBeNull();
      expect(readObject(dir, b1.hash).data.toString("utf8")).toBe("dup");
    } finally {
      cleanup(dir);
    }
  });

  test("a corrupted byte inside a pack makes readObject throw naming the hash", () => {
    const dir = tempDir();
    try {
      const b1 = blob("corrupt me");
      writePack(dir, "blob", [b1]);
      const file = packFileIn(dir);
      const raw = readFileSync(file);
      raw[0] ^= 0xff;
      writeFileSync(file, raw);
      expect(() => readObject(dir, b1.hash)).toThrow(b1.hash);
    } finally {
      cleanup(dir);
    }
  });

  test("a truncated pack is skipped by lazy loading and named by rebuildPackIndex", () => {
    const dir = tempDir();
    try {
      mkdirSync(join(dir, "objects", "packs"), { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, "objects", "packs", "broken.pack"), Buffer.from("truncated", "utf8"));
      expect(hasObject(dir, sha256Hex(Buffer.from("anything")))).toBe(false);
      expect(() => readObject(dir, sha256Hex(Buffer.from("anything")))).toThrow(/not found/);
      expect(() => rebuildPackIndex(dir)).toThrow(/broken\.pack/);
    } finally {
      cleanup(dir);
    }
  });

  test("rebuildPackIndex drops the in-memory index but still finds every object from trailers", () => {
    const dir = tempDir();
    try {
      const b1 = blob("one");
      const b2 = blob("two");
      const t1 = treePack();
      writePack(dir, "blob", [b1]);
      writePack(dir, "blob", [b2]);
      writePack(dir, "tree", [t1]);
      rebuildPackIndex(dir);
      expect(readObject(dir, b1.hash).data.toString("utf8")).toBe("one");
      expect(readObject(dir, b2.hash).data.toString("utf8")).toBe("two");
      expect(readObject(dir, t1.hash).kind).toBe("tree");
    } finally {
      cleanup(dir);
    }
  });

  test("a mixed pack holds blobs and trees in one file and keeps each kind", () => {
    const dir = tempDir();
    try {
      const b1 = blob("mixed-a");
      const t1 = treePack();
      expect(writePack(dir, "mixed", [b1, t1])).toMatch(/^[0-9a-f]{32}$/);
      const file = packFileIn(dir);
      const trailer = readPackTrailer(file);
      expect(trailer.kind).toBe("mixed");
      expect(trailer.objects.map((o) => o.kind)).toEqual(["blob", "tree"]);
      rebuildPackIndex(dir);
      expect(readObject(dir, b1.hash)).toEqual({ kind: "blob", data: b1.data });
      expect(readObject(dir, t1.hash)).toEqual({ kind: "tree", data: t1.data });
    } finally {
      cleanup(dir);
    }
  });

  test("mixed kinds in one call throw", () => {
    const dir = tempDir();
    try {
      const b1 = blob("x");
      const t1 = treePack();
      expect(() => writePack(dir, "blob", [b1, t1])).toThrow(/mixed/);
      expect(() => writePack(dir, "tree", [t1, b1])).toThrow(/mixed/);
      expect(hasObject(dir, b1.hash)).toBe(false);
    } finally {
      cleanup(dir);
    }
  });

  test("objects over SNAPSHOT_MAX_BYTES throw, as do hash mismatches", () => {
    const dir = tempDir();
    try {
      const big = Buffer.alloc(SNAPSHOT_MAX_BYTES + 1, 1);
      expect(() => writePack(dir, "blob", [{ hash: sha256Hex(big), kind: "blob", data: big }])).toThrow(
        /exceeds cap/,
      );
      const buf = Buffer.from("real", "utf8");
      expect(() => writePack(dir, "blob", [{ hash: sha256Hex(Buffer.from("fake")), kind: "blob", data: buf }])).toThrow(
        /hash mismatch/,
      );
      expect(() => writePack(dir, "blob", [{ hash: "not-a-hash", kind: "blob", data: buf }])).toThrow();
    } finally {
      cleanup(dir);
    }
  });

  test("readObject rejects bad hashes and names unknown ones", () => {
    const dir = tempDir();
    try {
      expect(() => readObject(dir, "xyz")).toThrow(/invalid object hash/);
      const unknown = sha256Hex(Buffer.from("nope"));
      expect(() => readObject(dir, unknown)).toThrow(unknown);
      expect(hasObject(dir, "xyz")).toBe(false);
    } finally {
      cleanup(dir);
    }
  });

  test("readBlob returns a pack blob when no loose blob exists, and prefers loose blobs", () => {
    const dir = tempDir();
    try {
      const data = Buffer.from("packed bytes", "utf8");
      const hash = sha256Hex(data);
      writePack(dir, "blob", [{ hash, kind: "blob", data }]);
      expect(readBlob(dir, hash).toString("utf8")).toBe("packed bytes");
      const looseHash = storeBlob(dir, "loose wins");
      expect(readBlob(dir, looseHash).toString("utf8")).toBe("loose wins");
      expect(() => readBlob(dir, sha256Hex(Buffer.from("absent")))).toThrow(/not found/);
    } finally {
      cleanup(dir);
    }
  });

  test("readBlob does not return tree objects from packs", () => {
    const dir = tempDir();
    try {
      const t1 = treePack();
      writePack(dir, "tree", [t1]);
      expect(hasObject(dir, t1.hash)).toBe(true);
      expect(() => readBlob(dir, t1.hash)).toThrow(/not found/);
    } finally {
      cleanup(dir);
    }
  });

  test("reading creates nothing on disk in a fresh state dir", () => {
    const dir = tempDir();
    try {
      const unknown = sha256Hex(Buffer.from("nothing here"));
      expect(hasObject(dir, unknown)).toBe(false);
      expect(() => readObject(dir, unknown)).toThrow();
      expect(() => readBlob(dir, unknown)).toThrow(/not found/);
      expect(existsSync(join(dir, "objects"))).toBe(false);
    } finally {
      cleanup(dir);
    }
  });
});
