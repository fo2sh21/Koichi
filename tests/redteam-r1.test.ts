import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint, rollbackToCheckpoint, type CheckpointManifest } from "../src/core/checkpoints.ts";
import { openLog, readRun, startRun, sweepOrphans } from "../src/core/event-log.ts";
import { acquireWorkspaceLease, releaseWorkspaceLease } from "../src/core/lease.ts";
import type { SqlDb } from "../src/core/sqlite.ts";
import { acquireRunProcessLock, isRunProcessLockAlive, readManifest, releaseRunProcessLock, sha256Hex } from "../src/core/state-dir.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { buildDirectGraph, type GraphManifestSpec } from "../src/graph/nodes.ts";

const scratchDirs: string[] = [];
afterAll(() => {
  for (const d of scratchDirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string): { root: string; stateDir: string } {
  const base = join(tmpdir(), `lma-rt1-${process.pid}-${name}-${Date.now()}`);
  scratchDirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

/** Calls `probe` just before any statement whose SQL matches `match` runs. */
function probeDb(db: SqlDb, match: RegExp, probe: (args: unknown[]) => void): SqlDb {
  return new Proxy(db, {
    get(t, p) {
      if (p === "query") {
        return (sql: string) => {
          const stmt = t.query(sql);
          if (!match.test(sql)) return stmt;
          return new Proxy(stmt, {
            get(st, k) {
              const v = Reflect.get(st, k) as unknown;
              if (k === "run") {
                return (...a: unknown[]) => {
                  probe(a);
                  return (v as (...x: unknown[]) => unknown).apply(st, a);
                };
              }
              return typeof v === "function" ? v.bind(st) : v;
            },
          });
        };
      }
      const v = Reflect.get(t, p) as unknown;
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}

describe("#17 checkpoint creation is atomic", () => {
  test("a failed checkpoints-row insert leaves no checkpoint.created event", () => {
    const { root, stateDir } = scratch("ckpt");
    writeFileSync(join(root, "a.txt"), "A");
    const db = openLog(":memory:");
    startRun(db, "r1");
    db.exec("CREATE TRIGGER ckpt_fail BEFORE INSERT ON checkpoints BEGIN SELECT RAISE(ABORT, 'injected'); END;");
    expect(() => createCheckpoint(db, "r1", { label: "c1", projectRoot: root, stateDir })).toThrow("injected");
    db.exec("DROP TRIGGER ckpt_fail;");
    expect(readRun(db, "r1").filter((e) => e.kind === "checkpoint.created")).toEqual([]);
    expect(db.query("SELECT id FROM checkpoints WHERE run_id = 'r1'").all()).toEqual([]);
    const ok = createCheckpoint(db, "r1", { label: "c1", projectRoot: root, stateDir });
    expect(ok.checkpointId).toBeGreaterThan(0);
  });
});

