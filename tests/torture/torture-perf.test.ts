import { defaultRegistry } from "../../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openLog } from "../../src/core/event-log.ts";
import { snapshotWorkspace } from "../../src/core/store/snapshot.ts";
import { restoreSessionToCheckpoint } from "../../src/core/store/user-restore.ts";
import { cleanup, scratch, seedSession, tree, write } from "./fixtures.ts";

afterAll(cleanup);

const FILES = 10_000;
const CHANGED = 100;
// CI keeps the strict budgets; a loaded dev machine is several times slower.
const SLACK = process.env.CI ? 1 : 5;
const rel = (i: number) => `d${Math.floor(i / 100)}/e${Math.floor(i / 10) % 10}/f${i}.txt`;

describe("torture: a 10k-file workspace", () => {
  test("checkpoint, change 100 files, rewind, all inside generous budgets", async () => {
    const s = scratch("perf");
    const timings: Record<string, number> = {};
    const time = <T>(name: string, fn: () => T): T => {
      const t0 = performance.now();
      const out = fn();
      timings[name] = Math.round(performance.now() - t0);
      return out;
    };
    const sess = seedSession(
      s,
      (r) => {
        for (let i = 0; i < FILES; i++) write(r, rel(i), `file ${i}\n`);
        time("coldSnapshot", () => snapshotWorkspace({ rootReal: r, stateDir: s.stateDir }));
      },
      (r) => {
        for (let i = 0; i < CHANGED; i++) write(r, rel(i * 97), `changed ${i}\n`);
        write(r, "new/added.txt", "added");
      },
    );
    time("warmFullScan", () => snapshotWorkspace({ rootReal: s.root, stateDir: s.stateDir }));

    const db = openLog(s.dbPath);
    let res;
    try {
      const t0 = performance.now();
      res = await restoreSessionToCheckpoint(db, sess.sessionId, sess.target, { registry: defaultRegistry(), projectRoot: s.root, stateDir: s.stateDir });
      timings.rewind = Math.round(performance.now() - t0);
    } finally {
      db.close();
    }
    console.log(`torture perf (${FILES} files, ${CHANGED} changed): ${JSON.stringify(timings)}`);

    expect({ ok: res?.ok, reason: res?.reason, restored: res?.restoredPaths?.length }).toEqual({ ok: true, reason: undefined, restored: CHANGED + 1 });
    expect(readFileSync(join(s.root, ...rel(97).split("/")), "utf8")).toBe("file 97\n");
    expect(tree(s)).toBe(sess.targetTree);
    expect(timings.coldSnapshot).toBeLessThan(15_000 * SLACK);
    expect(timings.warmFullScan).toBeLessThan(3_000 * SLACK);
    expect(timings.rewind).toBeLessThan(10_000 * SLACK);
  }, 300_000);
});
