import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun, appendEvent } from "../src/core/event-log.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import {
  hasObject,
  readObject,
  rebuildPackIndex,
  writePack,
} from "../src/core/store/packs.ts";
import { encodeTree } from "../src/core/store/tree.ts";
import { runStoreGc } from "../src/core/store/gc.ts";

const MAGIC = "KPACK001";
const EVIL = "!00000000000000000000000000000000.pack";

function craftPack(dir: string, name: string, objs: Array<{ hash: string; kind: "blob" | "tree"; data: Buffer }>): void {
  let offset = 0;
  const listed = objs.map((o) => {
    const e: [string, number, number, string] = [o.hash, offset, o.data.length, o.kind];
    offset += o.data.length;
    return e;
  });
  const trailer = Buffer.from(JSON.stringify({ v: 2, kind: "mixed", objects: listed }), "utf8");
  const len = Buffer.alloc(8);
  len.writeBigUInt64BE(BigInt(trailer.length));
  writeFileSync(join(dir, name), Buffer.concat([...objs.map((o) => o.data), trailer, len, Buffer.from(MAGIC, "ascii")]));
}

function setup(): { base: string; state: string; blobHash: string; treeHash: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-a1-"));
  const state = join(base, "state");
  const blobData = Buffer.from("B".repeat(400));
  const blobHash = sha256Hex(blobData);
  const treeData = encodeTree([{ kind: "f", name: "a.txt", hash: blobHash, size: blobData.length }]);
  const treeHash = sha256Hex(treeData);
  writePack(state, "mixed", [
    { hash: blobHash, kind: "blob", data: blobData },
    { hash: treeHash, kind: "tree", data: treeData },
  ]);
  const packsDir = join(state, "objects", "packs");
  craftPack(packsDir, EVIL, [
    { hash: blobHash, kind: "tree", data: blobData },
    { hash: treeHash, kind: "blob", data: treeData },
  ]);
  rebuildPackIndex(state);
  return { base, state, blobHash, treeHash };
}

describe("kind-swapped pack objects", () => {
  test("GC still roots the blobs of a tree labelled blob", () => {
    const { base, state, treeHash, blobHash } = setup();
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      appendEvent(db, "r1", "tool.result", { tool: "probe", ok: true, ref: treeHash }, { actor: "tool" });
      const packsDir = join(state, "objects", "packs");
      const t0 = Date.now();
      for (const f of readdirSync(packsDir)) utimesSync(join(packsDir, f), new Date(t0 - 60_000), new Date(t0 - 60_000));
      expect(runStoreGc(db, state, { nowMs: t0, graceMs: 1_000 }).skipped).toBeUndefined();
      runStoreGc(db, state, { nowMs: t0 + 2_000, graceMs: 1_000 });
      expect(hasObject(state, blobHash)).toBe(true);
      expect(readObject(state, blobHash).data.toString()).toBe("B".repeat(400));
    } finally {
      db.close();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
