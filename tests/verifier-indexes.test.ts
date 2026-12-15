import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import type { SqlDb } from "../src/core/sqlite.ts";
import { collectActiveEffectRecords } from "../src/graph/verifier-effects.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { verifyCompletionIntegrity } from "../src/graph/verifier-integrity.ts";
import { executeVerifyNode } from "../src/graph/verifier.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-vidx-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function countingDb(db: SqlDb, seen: string[]): SqlDb {
  return {
    query: (sql: string) => {
      seen.push(sql);
      return db.query(sql);
    },
    exec: (sql: string) => db.exec(sql),
    close: () => db.close(),
    transaction: (fn) => db.transaction(fn),
  };
}

function eventsSelects(seen: string[]): string[] {
  return seen.filter((sql) => sql.includes("FROM events"));
}

describe("verifier reads use targeted selects and indexed lookups", () => {
  test("effect collection, target resolution, and integrity stay constant-query with many effects", async () => {
    const { root, stateDir } = scratch();
    writeFileSync(join(root, "target.txt"), "second");
    const db = openLog(":memory:");
    try {
      startRun(db, "vidx");
      const ids: number[] = [];
      const abs = join(root, "target.txt");
      const targetHash = hashCanonicalPath(abs);
      for (let i = 0; i < 60; i++) {
        const ev = appendEvent(
          db,
          "vidx",
          "tool.result",
          {
            ok: true,
            nodeId: "w1",
            tool: "write_file",
            targetHash,
            output: { path: "target.txt", postSha256: i === 59 ? sha256Hex("second") : sha256Hex(`old-${i}`) },
          },
          { actor: "kernel" },
        );
        ids.push(ev.id);
      }

      const seen: string[] = [];
      const cdb = countingDb(db, seen);
      const effects = collectActiveEffectRecords(cdb, "vidx");
      expect(effects).toHaveLength(60);
      const collectSelects = eventsSelects(seen);
      expect(collectSelects.length).toBeLessThanOrEqual(2);
      expect(collectSelects.every((sql) => sql.includes("kind"))).toBe(true);

      const out = await executeVerifyNode({ registry: defaultRegistry(),
        db: cdb,
        runId: "vidx",
        nodeId: "v1",
        spec: { verifierKind: "file_hash", targetNodeId: "w1" },
        projectRoot: root,
      });
      expect(out.passed).toBe(true);
      expect(out.eventId).toBeGreaterThan(0);
      const passedPayload = (db.query("SELECT payload FROM events WHERE id = ?").get(out.eventId) as { payload: string });
      expect((JSON.parse(passedPayload.payload) as { effectEventId?: unknown }).effectEventId).toBe(ids[59]);

      seen.length = 0;
      const integrity = verifyCompletionIntegrity(cdb, "vidx", stateDir, { tier: "direct" });
      expect(integrity).toEqual({ ok: true });
      const integritySelects = eventsSelects(seen);
      expect(integritySelects.length).toBeGreaterThan(0);
      expect(integritySelects.every((sql) => sql.includes("kind"))).toBe(true);
    } finally {
      db.close();
    }
  });
});
