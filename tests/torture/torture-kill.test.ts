import { defaultRegistry } from "../../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openLog } from "../../src/core/event-log.ts";
import { listJournals } from "../../src/core/store/restore-journal.ts";
import { isCaseInsensitiveRoot } from "../../src/core/store/restore-paths.ts";
import { planRestore } from "../../src/core/store/restore-plan.ts";
import { recoverRestoreJournalsForPath } from "../../src/core/store/restore-startup.ts";
import { restoreSessionToCheckpoint } from "../../src/core/store/user-restore.ts";
import { cleanup, runChild, scratch, seedSession, tree, write } from "./fixtures.ts";

afterAll(cleanup);

function seed(name: string) {
  const s = scratch(name);
  const sess = seedSession(
    s,
    (r) => {
      write(r, "a.txt", "a target");
      write(r, "b.txt", "b target");
      write(r, "gone/c.txt", "c target");
      write(r, "Name.txt", "renamed");
    },
    (r) => {
      write(r, "a.txt", "a changed");
      write(r, "b.txt", "b changed\r\n");
      rmSync(join(r, "gone"), { recursive: true });
      write(r, "new/d.txt", "added");
      renameSync(join(r, "Name.txt"), join(r, "name2.txt"));
    },
  );
  return { s, sess };
}

describe("torture: the restoring process is killed at every journal step", () => {
  test("recovery lands on exactly now or exactly target, and a fresh rewind still works", async () => {
    const probe = seed("probe");
    const ops = planRestore(probe.s.stateDir, probe.sess.nowTree, probe.sess.targetTree, { caseInsensitive: isCaseInsensitiveRoot(probe.s.root) }).ops.length;
    expect(ops).toBeGreaterThanOrEqual(4);
    const points: { step: string; index?: number }[] = [{ step: "applying" }];
    for (let i = 0; i < ops; i++) points.push({ step: "before-op", index: i });
    points.push({ step: "after-ops" }, { step: "applied" });

    const outcomes: string[] = [];
    for (const p of points) {
      const { s, sess } = seed(`kill-${p.step}-${p.index ?? "x"}`);
      const run = await runChild({ dbPath: s.dbPath, stateDir: s.stateDir, root: s.root, sessionId: sess.sessionId, checkpointId: sess.target, ...p, action: "kill" });
      const { code, out } = await run.done;
      expect({ point: p, killed: code !== 0, out }).toEqual({ point: p, killed: true, out: "" });
      expect(listJournals(s.stateDir).length).toBe(1);

      recoverRestoreJournalsForPath(s.dbPath, s.stateDir);
      const end = tree(s);
      expect([sess.nowTree, sess.targetTree]).toContain(end);
      expect(listJournals(s.stateDir)).toEqual([]);
      outcomes.push(end === sess.targetTree ? "target" : "now");

      const db = openLog(s.dbPath);
      try {
        const again = await restoreSessionToCheckpoint(db, sess.sessionId, sess.target, { registry: defaultRegistry(), projectRoot: s.root, stateDir: s.stateDir });
        expect({ point: p, ok: again?.ok, reason: again?.reason }).toEqual({ point: p, ok: true, reason: undefined });
      } finally {
        db.close();
      }
      expect(tree(s)).toBe(sess.targetTree);
    }
    expect(outcomes).toContain("now");
    expect(outcomes).toContain("target");
  }, 180_000);
});
