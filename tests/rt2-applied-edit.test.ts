import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { listJournals } from "../src/core/store/restore-journal.ts";
import { restoreSessionToCheckpoint } from "../src/core/store/user-restore.ts";
import { cleanup, scratch, seedSession, write } from "./torture/fixtures.ts";

afterAll(cleanup);

test("#178: an edit to an already-applied file mid-restore abandons the restore and keeps the edit", async () => {
  const s = scratch("rt2-178");
  const sess = seedSession(
    s,
    (r) => {
      write(r, "a.txt", "a target");
      write(r, "b.txt", "b target");
    },
    (r) => {
      write(r, "a.txt", "a changed");
      write(r, "b.txt", "b changed");
    },
  );
  const db = openLog(s.dbPath);
  try {
    const res = await restoreSessionToCheckpoint(db, sess.sessionId, sess.target, { registry: defaultRegistry(),
      projectRoot: s.root,
      stateDir: s.stateDir,
      crashAt: (step, idx) => {
        if (step === "before-op" && idx === 1) write(s.root, "a.txt", "the user's edit");
      },
    });
    expect(res?.ok).toBe(false);
    expect(readFileSync(join(s.root, "a.txt"), "utf8")).toBe("the user's edit");
    expect(readFileSync(join(s.root, "b.txt"), "utf8")).toBe("b changed");
    expect(listJournals(s.stateDir)).toEqual([]);
  } finally {
    db.close();
  }
}, 20_000);
