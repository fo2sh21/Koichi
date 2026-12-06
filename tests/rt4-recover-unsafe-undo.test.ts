import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyJournal } from "../src/core/store/restore-apply.ts";
import { isCaseInsensitiveRoot } from "../src/core/store/restore-paths.ts";
import { listJournalsLenient, writeJournal, type RestoreJournal } from "../src/core/store/restore-journal.ts";
import { recoverRestoreJournals } from "../src/core/store/restore-startup.ts";
import { sha256Hex, storeBlob } from "../src/core/state-dir.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { cleanup, scratch } from "./torture/fixtures.ts";

afterAll(cleanup);

test("recovery with an unsafe path undoes the safe applied ops", () => {
  const s = scratch("rt4-unsafe-undo");
  const w0 = join(s.root, "w0.txt");
  const w1 = join(s.root, "w1.txt");
  writeFileSync(w0, "w0 stale");
  writeFileSync(w1, "w1 stale");
  const journal: RestoreJournal = {
    v: 1,
    id: "c100000000000001",
    runId: "r-c1",
    rootReal: s.root,
    caseInsensitive: isCaseInsensitiveRoot(s.root),
    preRestoreTree: null,
    targetTree: null,
    ops: [
      { kind: "write", path: "w0.txt", before: sha256Hex("w0 stale"), after: storeBlob(s.stateDir, "w0 target") },
      { kind: "write", path: "w1.txt", before: sha256Hex("w1 stale"), after: storeBlob(s.stateDir, "w1 target") },
    ],
    state: "prepared",
    createdAtMs: Date.now(),
  };
  storeBlob(s.stateDir, "w0 stale");
  storeBlob(s.stateDir, "w1 stale");
  writeJournal(s.stateDir, journal);
  try {
    applyJournal(s.stateDir, journal, {
      crashAt: (step, idx) => {
        if (step === "before-op" && idx === 1) throw new Error("simulated kill mid-restore");
      },
    });
  } catch (e) {
    if (!(e instanceof Error && e.message === "simulated kill mid-restore")) throw e;
  }
  expect(readFileSync(w0, "utf8")).toBe("w0 target");
  unlinkSync(w1);
  mkdirSync(w1);
  const db = openLog(s.dbPath);
  try {
    startRun(db, "r-c1");
    const outcomes = recoverRestoreJournals(db, s.stateDir);
    expect(outcomes).toEqual([{ journalId: journal.id, outcome: "conflict" }]);
    expect(listJournalsLenient(s.stateDir).journals).toEqual([]);
    expect(readFileSync(w0, "utf8")).toBe("w0 stale");
  } finally {
    db.close();
    rmSync(w1, { recursive: true, force: true });
  }
}, 20_000);
