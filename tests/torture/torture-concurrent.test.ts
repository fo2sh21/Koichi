import { defaultRegistry } from "../../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openLog } from "../../src/core/event-log.ts";
import { runStoreGc } from "../../src/core/store/gc.ts";
import { listJournals } from "../../src/core/store/restore-journal.ts";
import { isCaseInsensitiveRoot } from "../../src/core/store/restore-paths.ts";
import { planRestore } from "../../src/core/store/restore-plan.ts";
import { restoreSessionToCheckpoint, type UserRestoreResult } from "../../src/core/store/user-restore.ts";
import { cleanup, runChild, scratch, seedSession, tree, waitFor, write, type Scratch } from "./fixtures.ts";

afterAll(cleanup);

function seed(name: string) {
  const s = scratch(name);
  const sess = seedSession(
    s,
    (r) => {
      write(r, "a.txt", "a target");
      write(r, "b.txt", "b target");
      write(r, "z/last.txt", "last target");
    },
    (r) => {
      write(r, "a.txt", "a changed");
      write(r, "b.txt", "b changed");
      write(r, "z/last.txt", "last changed");
    },
  );
  return { s, sess };
}

function readAll(root: string, rel = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(join(root, rel))) {
    const r = rel === "" ? name : `${rel}/${name}`;
    const abs = join(root, ...r.split("/"));
    if (statSync(abs).isDirectory()) Object.assign(out, readAll(root, r));
    else out[r] = readFileSync(abs).toString("base64");
  }
  return out;
}

function pausedChild(s: Scratch, sess: ReturnType<typeof seed>["sess"], step: string, index?: number) {
  const gate = join(s.base, `gate-${step}-${index ?? "x"}`);
  const run = runChild({ dbPath: s.dbPath, stateDir: s.stateDir, root: s.root, sessionId: sess.sessionId, checkpointId: sess.target, step, index, action: "pause", gate });
  return {
    ready: () => waitFor(`${gate}.ready`),
    go: async (): Promise<UserRestoreResult> => {
      writeFileSync(`${gate}.go`, "");
      const { code, out, err } = await run.done;
      expect({ code, err }).toEqual({ code: 0, err: "" });
      return JSON.parse(out) as UserRestoreResult;
    },
  };
}

describe("torture: the user and GC act while a restore is in flight", () => {
  for (const at of [{ step: "applying" }, { step: "before-op", index: 1 }]) {
    test(`a user edit to a planned file at ${at.step} keeps the user's bytes and abandons cleanly`, async () => {
      const { s, sess } = seed(`edit-${at.step}`);
      const ops = planRestore(s.stateDir, sess.nowTree, sess.targetTree, { caseInsensitive: isCaseInsensitiveRoot(s.root) }).ops;
      expect(ops.length).toBeGreaterThanOrEqual(3);
      const victim = ops[ops.length - 1]!.path;
      const expected = readAll(s.root);
      expected[victim] = Buffer.from("the user's edit").toString("base64");

      const child = pausedChild(s, sess, at.step, at.index);
      await child.ready();
      write(s.root, victim, "the user's edit");
      const res = await child.go();

      expect({ ok: res.ok, reason: res.reason }).toEqual({ ok: false, reason: `restore conflict at ${victim}` });
      expect(readAll(s.root)).toEqual(expected);
      expect(listJournals(s.stateDir)).toEqual([]);
    }, 60_000);
  }

  test("GC refuses to run mid-restore, then a full GC keeps the way back", async () => {
    const { s, sess } = seed("gc");
    const child = pausedChild(s, sess, "before-op", 0);
    await child.ready();
    const db = openLog(s.dbPath);
    try {
      expect(runStoreGc(db, s.stateDir, { graceMs: 0 }).skipped).toBe("journal_live");
      const res = await child.go();
      expect({ ok: res.ok, reason: res.reason }).toEqual({ ok: true, reason: undefined });
      expect(tree(s)).toBe(sess.targetTree);

      expect(runStoreGc(db, s.stateDir, { graceMs: 0 }).skipped).toBeUndefined();
      const pre = db.query("SELECT id FROM checkpoints WHERE label LIKE 'PRE_RESTORE_%' ORDER BY id DESC").get() as { id: number };
      const back = await restoreSessionToCheckpoint(db, sess.sessionId, pre.id, { registry: defaultRegistry(), projectRoot: s.root, stateDir: s.stateDir });
      expect({ ok: back?.ok, reason: back?.reason }).toEqual({ ok: true, reason: undefined });
    } finally {
      db.close();
    }
    expect(tree(s)).toBe(sess.nowTree);
  }, 60_000);
});
