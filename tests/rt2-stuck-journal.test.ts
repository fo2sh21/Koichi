import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { runStoreGc } from "../src/core/store/gc.ts";
import { writeJournal, type RestoreJournal } from "../src/core/store/restore-journal.ts";
import { recoverRestoreJournals } from "../src/core/store/restore-startup.ts";
import { cleanup, scratch } from "./torture/fixtures.ts";

afterAll(cleanup);

function journal(id: string, rootReal: string): RestoreJournal {
  return { v: 1, id, runId: "run-gone", rootReal, caseInsensitive: false, preRestoreTree: null, targetTree: null, ops: [], state: "applying", createdAtMs: Date.now() };
}

const jsonFiles = (stateDir: string): string[] => readdirSync(join(stateDir, "journals")).filter((f) => f.endsWith(".json"));

test("#180: a journal whose project folder was deleted is dropped so GC can run again", () => {
  const s = scratch("rt2-180");
  writeJournal(s.stateDir, journal("fedcba9876543210", join(s.base, "proj-gone")));
  const db = openLog(s.dbPath);
  try {
    expect(recoverRestoreJournals(db, s.stateDir)).toEqual([{ journalId: "fedcba9876543210", outcome: "abandoned" }]);
    expect(jsonFiles(s.stateDir)).toEqual([]);
    expect((runStoreGc(db, s.stateDir, { graceMs: 0 }) as { skipped?: string }).skipped).toBeUndefined();
  } finally {
    db.close();
  }
});

const freeDrive = process.platform === "win32" ? "QRSTUVWXYZ".split("").find((d) => !existsSync(`${d}:\\`)) : undefined;

test.skipIf(freeDrive === undefined)("#180: a journal whose root sits on a missing drive (offline) stays in place", () => {
  const s = scratch("rt2-180-offline");
  writeJournal(s.stateDir, journal("0123456789abcdef", `${freeDrive}:\\proj`));
  mkdirSync(join(s.base, "unrelated"));
  const db = openLog(s.dbPath);
  try {
    recoverRestoreJournals(db, s.stateDir);
    expect(jsonFiles(s.stateDir)).toEqual(["0123456789abcdef.json"]);
  } finally {
    db.close();
  }
});
