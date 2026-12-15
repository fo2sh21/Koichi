import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { runCli } from "../src/runtime/cli.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string): { base: string; root: string; stateDir: string; dbPath: string } {
  const base = mkdtempSync(join(tmpdir(), `lma-storecmd-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "v0");
  return { base, root, stateDir, dbPath: join(base, "harness.db") };
}

function seedDb(root: string, stateDir: string, dbPath: string, runId: string): number {
  const db = openLog(dbPath);
  try {
    startRun(db, runId);
    return createCheckpoint(db, runId, { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir }).checkpointId;
  } finally {
    db.close();
  }
}

function flags(s: { root: string; stateDir: string; dbPath: string }): string[] {
  return ["--db", s.dbPath, "--state-dir", s.stateDir, "--project-root", s.root];
}

describe("store command", () => {
  test("gc --dry-run exits 0 with a report", async () => {
    const s = scratch("gc");
    seedDb(s.root, s.stateDir, s.dbPath, "r1");
    const res = await runCli(["store", "gc", "--dry-run", ...flags(s)]);
    expect(res.exitCode).toBe(0);
    const out = res.output as Record<string, unknown>;
    expect(out["skipped"]).toBeUndefined();
    expect(typeof out["marked"]).toBe("number");
    expect(typeof out["swept"]).toBe("number");
    expect(typeof out["generation"]).toBe("number");
  });

  test("verify exits 0 clean and 1 on a corrupt object", async () => {
    const s = scratch("verify");
    seedDb(s.root, s.stateDir, s.dbPath, "r1");
    const clean = await runCli(["store", "verify", ...flags(s)]);
    expect(clean.exitCode).toBe(0);
    const packsDir = join(s.stateDir, "objects", "packs");
    const target = readdirSync(packsDir)
      .filter((f) => f.endsWith(".pack"))
      .sort()
      .map((f) => join(packsDir, f))[0]!;
    const buf = readFileSync(target);
    buf[0] ^= 1;
    writeFileSync(target, buf);
    const dirty = await runCli(["store", "verify", ...flags(s)]);
    expect(dirty.exitCode).toBe(1);
    expect(((dirty.output as { badObjects: unknown[] }).badObjects).length).toBeGreaterThan(0);
  });

  test("verify --repair quarantines a bad-trailer pack", async () => {
    const s = scratch("repair");
    seedDb(s.root, s.stateDir, s.dbPath, "r1");
    const packsDir = join(s.stateDir, "objects", "packs");
    const target = readdirSync(packsDir)
      .filter((f) => f.endsWith(".pack"))
      .sort()
      .map((f) => join(packsDir, f))[0]!;
    writeFileSync(target, readFileSync(target).subarray(0, 10));
    const res = await runCli(["store", "verify", "--repair", ...flags(s)]);
    expect(res.exitCode).toBe(1);
    const out = res.output as { badPacks: string[]; quarantined: string[] };
    expect(out.badPacks).toEqual([target]);
    expect(out.quarantined).toHaveLength(1);
  });

  test("pin and unpin through runCli", async () => {
    const s = scratch("pin");
    const ckId = seedDb(s.root, s.stateDir, s.dbPath, "r1");
    const pin = await runCli(["store", "pin", String(ckId), ...flags(s)]);
    expect(pin.exitCode).toBe(0);
    expect(pin.output).toMatchObject({ checkpointId: ckId, pinned: true });
    const db = openLog(s.dbPath);
    try {
      const row = db.query("SELECT pinned FROM checkpoints WHERE id = ?").get(ckId) as { pinned: number };
      expect(row.pinned).toBe(1);
    } finally {
      db.close();
    }
    const unpin = await runCli(["store", "unpin", String(ckId), ...flags(s)]);
    expect(unpin.exitCode).toBe(0);
    expect(unpin.output).toMatchObject({ checkpointId: ckId, pinned: false });
    const db2 = openLog(s.dbPath);
    try {
      const row = db2.query("SELECT pinned FROM checkpoints WHERE id = ?").get(ckId) as { pinned: number };
      expect(row.pinned).toBe(0);
    } finally {
      db2.close();
    }
  });
});
