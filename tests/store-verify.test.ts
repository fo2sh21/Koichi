import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint, rollbackToCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { readBlob, sha256Hex, writeManifest } from "../src/core/state-dir.ts";
import { readObject, writePack } from "../src/core/store/packs.ts";
import { verifyStore } from "../src/core/store/verify.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string): { base: string; root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), `lma-verify-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "v0");
  return { base, root, stateDir };
}

function packFilesFull(stateDir: string): string[] {
  return readdirSync(join(stateDir, "objects", "packs"))
    .filter((f) => f.endsWith(".pack"))
    .sort()
    .map((f) => join(stateDir, "objects", "packs", f));
}

function seedRun(root: string, stateDir: string, db: ReturnType<typeof openLog>, runId: string) {
  startRun(db, runId);
  return createCheckpoint(db, runId, { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
}

describe("store verify", () => {
  test("clean store reports nothing", () => {
    const { root, stateDir } = scratch("clean");
    const db = openLog(":memory:");
    try {
      seedRun(root, stateDir, db, "r1");
      const report = verifyStore(db, stateDir);
      expect(report.packs).toBeGreaterThanOrEqual(1);
      expect(report.objects).toBeGreaterThanOrEqual(1);
      expect(report.badPacks).toEqual([]);
      expect(report.badObjects).toEqual([]);
      expect(report.missing).toEqual([]);
      expect(report.quarantined).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("flipped object byte is reported as a bad object and stays put on repair", () => {
    const { root, stateDir } = scratch("flipped");
    const db = openLog(":memory:");
    try {
      seedRun(root, stateDir, db, "r1");
      const files = packFilesFull(stateDir);
      const target = files.sort(
        (a, b) => readFileSync(b).length - readFileSync(a).length,
      )[0]!;
      const buf = readFileSync(target);
      buf[0] ^= 1;
      writeFileSync(target, buf);
      const report = verifyStore(db, stateDir);
      expect(report.badPacks).toEqual([]);
      expect(report.badObjects.length).toBeGreaterThan(0);
      expect(report.quarantined).toEqual([]);
      const repaired = verifyStore(db, stateDir, { repair: true });
      expect(repaired.badObjects.length).toBeGreaterThan(0);
      expect(repaired.quarantined).toEqual([]);
      expect(existsSync(target)).toBe(true);
    } finally {
      db.close();
    }
  });

  test("truncated pack is quarantined on repair while bad-object pack stays", () => {
    const { root, stateDir } = scratch("truncated");
    const db = openLog(":memory:");
    try {
      seedRun(root, stateDir, db, "r1");
      writeFileSync(join(root, "b.txt"), "second pack");
      createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "c1", projectRoot: root, stateDir });
      const files = packFilesFull(stateDir);
      expect(files.length).toBeGreaterThanOrEqual(2);
      const [badTrailer, badObject] = files;
      writeFileSync(badTrailer!, readFileSync(badTrailer!).subarray(0, 10));
      const flipped = readFileSync(badObject!);
      flipped[0] ^= 1;
      writeFileSync(badObject!, flipped);
      const report = verifyStore(db, stateDir);
      expect(report.badPacks).toEqual([badTrailer]);
      expect(report.badObjects.length).toBeGreaterThan(0);
      const repaired = verifyStore(db, stateDir, { repair: true });
      expect(repaired.quarantined).toHaveLength(1);
      expect(existsSync(badTrailer!)).toBe(false);
      expect(existsSync(repaired.quarantined[0]!)).toBe(true);
      expect(repaired.quarantined[0]!.startsWith(join(stateDir, "objects", "quarantine"))).toBe(true);
      expect(existsSync(badObject!)).toBe(true);
      const again = verifyStore(db, stateDir);
      expect(again.badPacks).toEqual([]);
      expect(again.badObjects.length).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  test("deleted packs are reported as missing", () => {
    const { root, stateDir } = scratch("deleted");
    const db = openLog(":memory:");
    try {
      const ck = seedRun(root, stateDir, db, "r1");
      const row = db.query("SELECT tree_ref FROM checkpoints WHERE id = ?").get(ck.checkpointId) as {
        tree_ref: string;
      };
      for (const f of packFilesFull(stateDir)) unlinkSync(f);
      const report = verifyStore(db, stateDir);
      expect(report.packs).toBe(0);
      expect(report.badPacks).toEqual([]);
      expect(report.missing).toContainEqual({ checkpointId: ck.checkpointId, hash: row.tree_ref });
    } finally {
      db.close();
    }
  });

  test("rollback needing a missing blob refuses instead of crashing", async () => {
    const { root, stateDir } = scratch("rollback-blob");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      const a = join(root, "a.txt");
      const ck = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
      const treeRef = (db.query("SELECT tree_ref FROM checkpoints WHERE id = ?").get(ck.checkpointId) as { tree_ref: string }).tree_ref;
      writePack(stateDir, "tree", [{ hash: treeRef, kind: "tree", data: readObject(stateDir, treeRef).data }], { allowExisting: true });
      const out = await writeFileTool.run({ path: "a.txt", content: "v1" }, { projectRoot: root, abs: a, stateDir });
      appendEvent(
        db,
        "r1",
        "tool.result",
        {
          tool: "write_file",
          ok: true,
          effectClass: "file_write",
          reversibility: "reversible",
          targetHash: hashCanonicalPath(a),
          targetManifestRef: writeManifest(stateDir, { abs: a }),
          output: out,
        },
        { actor: "tool" },
      );
      const blobV0 = sha256Hex(Buffer.from("v0"));
      rmSync(join(stateDir, "blobs", blobV0), { force: true });
      const files = packFilesFull(stateDir);
      for (const f of files) renameSync(f, `${f}.aside`);
      const holders: string[] = [];
      for (const f of files) {
        renameSync(`${f}.aside`, f);
        try {
          readBlob(stateDir, blobV0);
          holders.push(f);
        } catch {
        }
        renameSync(f, `${f}.aside`);
      }
      for (const f of files) {
        if (!holders.includes(f)) renameSync(`${f}.aside`, f);
      }
      expect(holders.length).toBeGreaterThan(0);
      expect(() => readBlob(stateDir, blobV0)).toThrow(/blob not found|pack missing/);
      const res = await rollbackToCheckpoint(db, "r1", ck.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir });
      expect(res).toMatchObject({ ok: false, blocked: true });
      expect(String((res as { reason?: unknown }).reason ?? "")).toMatch(/baseline blob missing/);
      expect(readFileSync(a, "utf8")).toBe("v1");
      for (const h of holders) renameSync(`${h}.aside`, h);
    } finally {
      db.close();
    }
  });

  test("rollback with an unreadable tree refuses instead of crashing", async () => {
    const { root, stateDir } = scratch("rollback-tree");
    const db = openLog(":memory:");
    try {
      const ck = seedRun(root, stateDir, db, "r1");
      for (const f of packFilesFull(stateDir)) unlinkSync(f);
      const res = await rollbackToCheckpoint(db, "r1", ck.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir });
      expect(res).toMatchObject({ ok: false, blocked: true });
      expect(String((res as { reason?: unknown }).reason ?? "")).toMatch(/manifest\/tree unavailable/);
    } finally {
      db.close();
    }
  });
});
