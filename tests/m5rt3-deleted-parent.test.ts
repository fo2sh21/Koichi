import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { recoverRestoreJournals } from "../src/core/store/restore-startup.ts";
import { listJournalsLenient } from "../src/core/store/restore-journal.ts";
import { restoreSessionToCheckpoint } from "../src/core/store/user-restore.ts";
import { openLog } from "../src/core/event-log.ts";
import { rootRealOf } from "../src/tools/contracts.ts";
import { cleanup, scratch, seedSession, write } from "./torture/fixtures.ts";

afterAll(cleanup);

test("m5 rt3 #191: a restore journal whose project folder and parent are both gone must still resolve", async () => {
  const s = scratch("laneB-b3");
  const nestedBase = join(s.base, "nest");
  const nestedRoot = rootRealOf(join(nestedBase, "proj")) ?? join(nestedBase, "proj");
  mkdirSync(nestedRoot, { recursive: true });
  const s2 = { ...s, root: nestedRoot };
  const sess = seedSession(
    s2,
    (r) => {
      write(r, "a.txt", "a target");
    },
    (r) => {
      write(r, "a.txt", "a changed");
    },
  );
  const db = openLog(s.dbPath);
  try {
    await restoreSessionToCheckpoint(db, sess.sessionId, sess.target, { registry: defaultRegistry(),
      projectRoot: nestedRoot,
      stateDir: s.stateDir,
      crashAt: (step) => {
        if (step === "applying") throw new Error("simulated crash with journal open");
      },
    }).catch((e) => {
      if (!(e instanceof Error && e.message === "simulated crash with journal open")) throw e;
    });
    expect(listJournalsLenient(s.stateDir).journals.length).toBe(1);
    rmSync(nestedBase, { recursive: true, force: true });
    let outcomes: unknown = null;
    let threw: unknown = null;
    try {
      outcomes = recoverRestoreJournals(db, s.stateDir);
    } catch (e) {
      threw = e;
    }
    expect({ threw: threw instanceof Error ? threw.message : threw, outcomes }).toEqual({
      threw: null,
      outcomes: [{ journalId: expect.any(String), outcome: "abandoned" }],
    });
    expect(listJournalsLenient(s.stateDir).journals).toEqual([]);
  } finally {
    db.close();
  }
}, 20_000);
