import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { hasObject, readObject, rebuildPackIndex, writePack } from "../src/core/store/packs.ts";
import { encodeTree } from "../src/core/store/tree.ts";
import { runStoreGc } from "../src/core/store/gc.ts";
import { setCheckpointPinned } from "../src/core/store/retention.ts";
import { tryAcquireStoreExclusive } from "../src/core/store/store-lease.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string): { base: string; root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), `lma-gc-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "v0");
  return { base, root, stateDir };
}

function packFiles(stateDir: string): string[] {
  try {
    return readdirSync(join(stateDir, "objects", "packs"))
      .filter((f) => f.endsWith(".pack"))
      .sort();
  } catch {
    return [];
  }
}

function oldify(stateDir: string, ms: number): void {
  const t = new Date(ms);
  for (const f of packFiles(stateDir)) utimesSync(join(stateDir, "objects", "packs", f), t, t);
}

function orphanBlob(stateDir: string, content: string): { hash: string; data: Buffer } {
  const data = Buffer.from(content);
  const hash = sha256Hex(data);
  writePack(stateDir, "blob", [{ hash, kind: "blob", data }]);
  return { hash, data };
}

function ageCheckpoint(db: ReturnType<typeof openLog>, id: number, days: number): void {
  db.query("UPDATE checkpoints SET created_at = ? WHERE id = ?").run(
    new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString(),
    id,
  );
}

describe("store gc", () => {
  test("orphan pack is marked first and swept after the grace", () => {
    const { stateDir } = scratch("mark-sweep");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      const { hash } = orphanBlob(stateDir, "orphan-1");
      const t0 = Date.now();
      oldify(stateDir, t0 - 60_000);
      const r1 = runStoreGc(db, stateDir, { nowMs: t0, graceMs: 1_000 });
      expect(r1.skipped).toBeUndefined();
      expect(r1.marked).toBe(1);
      expect(r1.swept).toBe(0);
      expect(r1.packsDeleted).toBe(0);
      expect(hasObject(stateDir, hash)).toBe(true);
      const marks = JSON.parse(readFileSync(join(stateDir, "objects", "gc-marks.json"), "utf8")) as Record<
        string,
        number
      >;
      expect(Object.keys(marks)).toEqual([hash]);
      const r2 = runStoreGc(db, stateDir, { nowMs: t0 + 2_000, graceMs: 1_000 });
      expect(r2.marked).toBe(0);
      expect(r2.swept).toBe(1);
      expect(r2.packsDeleted).toBe(1);
      expect(r2.bytesFreed).toBeGreaterThan(0);
      expect(r2.generation).toBe(1);
      expect(hasObject(stateDir, hash)).toBe(false);
    } finally {
      db.close();
    }
  });

  test("young packs are untouched", () => {
    const { stateDir } = scratch("young");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      const { hash } = orphanBlob(stateDir, "young-orphan");
      const r = runStoreGc(db, stateDir, { nowMs: Date.now(), graceMs: 24 * 60 * 60 * 1000 });
      expect(r.marked).toBe(0);
      expect(r.swept).toBe(0);
      expect(r.packsDeleted).toBe(0);
      expect(r.bytesFreed).toBe(0);
      expect(hasObject(stateDir, hash)).toBe(true);
    } finally {
      db.close();
    }
  });

  test("reuse clears the mark and the object survives", () => {
    const { stateDir } = scratch("reuse");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      const { hash } = orphanBlob(stateDir, "reused-orphan");
      const t0 = Date.now();
      oldify(stateDir, t0 - 60_000);
      const r1 = runStoreGc(db, stateDir, { nowMs: t0, graceMs: 1_000 });
      expect(r1.marked).toBe(1);
      appendEvent(db, "r1", "tool.result", { tool: "probe", ok: true, ref: hash }, { actor: "tool" });
      const r2 = runStoreGc(db, stateDir, { nowMs: t0 + 2_000, graceMs: 1_000 });
      expect(r2.swept).toBe(0);
      expect(r2.packsDeleted).toBe(0);
      const marks = JSON.parse(readFileSync(join(stateDir, "objects", "gc-marks.json"), "utf8")) as Record<
        string,
        number
      >;
      expect(Object.keys(marks)).toEqual([]);
      expect(readObject(stateDir, hash).data.toString()).toBe("reused-orphan");
    } finally {
      db.close();
    }
  });

  test("event-payload-only refs are kept across the sweep window", () => {
    const { stateDir } = scratch("payload-ref");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      const { hash } = orphanBlob(stateDir, "payload-kept");
      appendEvent(db, "r1", "tool.result", { tool: "probe", ok: true, ref: hash }, { actor: "tool" });
      const t0 = Date.now();
      oldify(stateDir, t0 - 60_000);
      const r1 = runStoreGc(db, stateDir, { nowMs: t0, graceMs: 1_000 });
      expect(r1.marked).toBe(0);
      const r2 = runStoreGc(db, stateDir, { nowMs: t0 + 2_000, graceMs: 1_000 });
      expect(r2.swept).toBe(0);
      expect(r2.packsDeleted).toBe(0);
      expect(readObject(stateDir, hash).data.toString()).toBe("payload-kept");
    } finally {
      db.close();
    }
  });

  test("expired checkpoint data is collected while pinned data is kept", () => {
    const { root, stateDir } = scratch("expired");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      writeFileSync(join(root, "a.txt"), "old-bytes");
      const oldCk = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "old", projectRoot: root, stateDir });
      writeFileSync(join(root, "a.txt"), "new-bytes");
      createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "new", projectRoot: root, stateDir });
      ageCheckpoint(db, oldCk.checkpointId, 40);
      const t0 = Date.now();
      oldify(stateDir, t0 - 60_000);
      runStoreGc(db, stateDir, { nowMs: t0, graceMs: 1_000 });
      const r2 = runStoreGc(db, stateDir, { nowMs: t0 + 2_000, graceMs: 1_000 });
      expect(r2.swept).toBeGreaterThan(0);
      expect(hasObject(stateDir, sha256Hex(Buffer.from("old-bytes")))).toBe(false);
      expect(readObject(stateDir, sha256Hex(Buffer.from("new-bytes"))).data.toString()).toBe("new-bytes");
    } finally {
      db.close();
    }
  });

  test("pinned old checkpoint data survives expiry and gc", () => {
    const { root, stateDir } = scratch("pinned");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      writeFileSync(join(root, "a.txt"), "pinned-bytes");
      const oldCk = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "old", projectRoot: root, stateDir });
      writeFileSync(join(root, "a.txt"), "newer-bytes");
      createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "new", projectRoot: root, stateDir });
      setCheckpointPinned(db, oldCk.checkpointId, true);
      ageCheckpoint(db, oldCk.checkpointId, 40);
      const t0 = Date.now();
      oldify(stateDir, t0 - 60_000);
      runStoreGc(db, stateDir, { nowMs: t0, graceMs: 1_000 });
      const r2 = runStoreGc(db, stateDir, { nowMs: t0 + 2_000, graceMs: 1_000 });
      expect(r2.packsDeleted).toBe(0);
      expect(readObject(stateDir, sha256Hex(Buffer.from("pinned-bytes"))).data.toString()).toBe("pinned-bytes");
    } finally {
      db.close();
    }
  });

  test("pack more than half swept is rewritten, pack under half swept is left", () => {
    const { stateDir } = scratch("rewrite");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      const big = Buffer.alloc(200, "x");
      const bigHash = sha256Hex(big);
      const liveA = Buffer.from("live-a");
      const liveB = Buffer.from("live-b");
      const liveAHash = sha256Hex(liveA);
      const liveBHash = sha256Hex(liveB);
      writePack(stateDir, "blob", [
        { hash: bigHash, kind: "blob", data: big },
        { hash: liveAHash, kind: "blob", data: liveA },
        { hash: liveBHash, kind: "blob", data: liveB },
      ]);
      const small = Buffer.from("s");
      const smallHash = sha256Hex(small);
      const liveC = Buffer.alloc(200, "y");
      const liveD = Buffer.alloc(200, "z");
      const liveCHash = sha256Hex(liveC);
      const liveDHash = sha256Hex(liveD);
      writePack(stateDir, "blob", [
        { hash: smallHash, kind: "blob", data: small },
        { hash: liveCHash, kind: "blob", data: liveC },
        { hash: liveDHash, kind: "blob", data: liveD },
      ]);
      for (const h of [liveAHash, liveBHash, liveCHash, liveDHash]) {
        appendEvent(db, "r1", "tool.result", { tool: "probe", ok: true, ref: h }, { actor: "tool" });
      }
      const before = packFiles(stateDir);
      expect(before).toHaveLength(2);
      const t0 = Date.now();
      oldify(stateDir, t0 - 60_000);
      const r1 = runStoreGc(db, stateDir, { nowMs: t0, graceMs: 1_000 });
      expect(r1.marked).toBe(2);
      expect(r1.swept).toBe(0);
      const r2 = runStoreGc(db, stateDir, { nowMs: t0 + 2_000, graceMs: 1_000 });
      expect(r2.swept).toBe(1);
      expect(r2.packsRewritten).toBe(1);
      expect(r2.packsDeleted).toBe(1);
      const after = packFiles(stateDir);
      expect(after).toHaveLength(2);
      expect(after.some((f) => !before.includes(f))).toBe(true);
      expect(readObject(stateDir, liveAHash).data.toString()).toBe("live-a");
      expect(readObject(stateDir, liveBHash).data.toString()).toBe("live-b");
      expect(hasObject(stateDir, bigHash)).toBe(false);
      expect(hasObject(stateDir, smallHash)).toBe(true);
      expect(after.filter((f) => before.includes(f))).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("rewriting a mixed pack keeps each object's kind", () => {
    const { stateDir } = scratch("rewrite-mixed");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      const big = Buffer.alloc(400, "x");
      const live = Buffer.from("live-blob");
      const liveHash = sha256Hex(live);
      const tree = encodeTree([{ kind: "f", name: "a.txt", hash: liveHash, size: live.length }]);
      const treeHash = sha256Hex(tree);
      writePack(stateDir, "mixed", [
        { hash: sha256Hex(big), kind: "blob", data: big },
        { hash: liveHash, kind: "blob", data: live },
        { hash: treeHash, kind: "tree", data: tree },
      ]);
      appendEvent(db, "r1", "tool.result", { tool: "probe", ok: true, ref: treeHash }, { actor: "tool" });
      const t0 = Date.now();
      oldify(stateDir, t0 - 60_000);
      runStoreGc(db, stateDir, { nowMs: t0, graceMs: 1_000 });
      const r2 = runStoreGc(db, stateDir, { nowMs: t0 + 2_000, graceMs: 1_000 });
      expect(r2.packsRewritten).toBe(1);
      rebuildPackIndex(stateDir);
      expect(hasObject(stateDir, sha256Hex(big))).toBe(false);
      expect(readObject(stateDir, liveHash)).toEqual({ kind: "blob", data: live });
      expect(readObject(stateDir, treeHash)).toEqual({ kind: "tree", data: tree });
    } finally {
      db.close();
    }
  });

  test("held exclusive lease reports lease_busy without touching anything", () => {
    const { stateDir } = scratch("lease");
    const db = openLog(":memory:");
    const lease = tryAcquireStoreExclusive(stateDir);
    try {
      expect(lease).not.toBeNull();
      startRun(db, "r1");
      orphanBlob(stateDir, "busy-orphan");
      const before = packFiles(stateDir);
      const r = runStoreGc(db, stateDir, { nowMs: Date.now(), graceMs: 1 });
      expect(r.skipped).toBe("lease_busy");
      expect(r.marked).toBe(0);
      expect(r.swept).toBe(0);
      expect(r.packsDeleted).toBe(0);
      expect(r.packsRewritten).toBe(0);
      expect(r.bytesFreed).toBe(0);
      expect(packFiles(stateDir)).toEqual(before);
      expect(existsSync(join(stateDir, "objects", "gc-marks.json"))).toBe(false);
    } finally {
      lease?.release();
      db.close();
    }
  });

  test("dry run changes nothing on disk", () => {
    const { stateDir } = scratch("dryrun");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      const { hash } = orphanBlob(stateDir, "dry-orphan");
      const t0 = Date.now();
      oldify(stateDir, t0 - 60_000);
      runStoreGc(db, stateDir, { nowMs: t0, graceMs: 1_000 });
      const packsBefore = packFiles(stateDir);
      const marksBefore = readFileSync(join(stateDir, "objects", "gc-marks.json"), "utf8");
      const genBefore = existsSync(join(stateDir, "objects", "gc-generation"))
        ? readFileSync(join(stateDir, "objects", "gc-generation"), "utf8")
        : null;
      const r = runStoreGc(db, stateDir, { nowMs: t0 + 2_000, graceMs: 1_000, dryRun: true });
      expect(r.swept).toBe(1);
      expect(packFiles(stateDir)).toEqual(packsBefore);
      expect(readFileSync(join(stateDir, "objects", "gc-marks.json"), "utf8")).toBe(marksBefore);
      expect(
        existsSync(join(stateDir, "objects", "gc-generation"))
          ? readFileSync(join(stateDir, "objects", "gc-generation"), "utf8")
          : null,
      ).toBe(genBefore);
      expect(hasObject(stateDir, hash)).toBe(true);
    } finally {
      db.close();
    }
  });
});
