import { afterAll, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyJournal, RestoreConflictError } from "../src/core/store/restore-apply.ts";
import { isCaseInsensitiveRoot } from "../src/core/store/restore-paths.ts";
import type { RestoreJournal } from "../src/core/store/restore-journal.ts";
import { sha256Hex, storeBlob } from "../src/core/state-dir.ts";
import { cleanup, scratch } from "./torture/fixtures.ts";

afterAll(cleanup);

test("m5 rt3 #189: an edit to an already-in-target-state file mid-restore must abandon, not succeed", () => {
  const s = scratch("laneB-b1");
  const aAbs = join(s.root, "a.txt");
  const bAbs = join(s.root, "b.txt");
  writeFileSync(aAbs, "a target");
  writeFileSync(bAbs, "b stale");
  const blobA = storeBlob(s.stateDir, "a target");
  const blobB = storeBlob(s.stateDir, "b target");
  storeBlob(s.stateDir, "a stale");
  storeBlob(s.stateDir, "b stale");
  const journal: RestoreJournal = {
    v: 1,
    id: "0123456789abcdef",
    runId: "r-b1",
    rootReal: s.root,
    caseInsensitive: isCaseInsensitiveRoot(s.root),
    preRestoreTree: null,
    targetTree: null,
    ops: [
      { kind: "write", path: "a.txt", before: sha256Hex("a stale"), after: blobA },
      { kind: "write", path: "b.txt", before: sha256Hex("b stale"), after: blobB },
    ],
    state: "prepared",
    createdAtMs: Date.now(),
  };
  let conflict = false;
  try {
    applyJournal(s.stateDir, journal, {
      crashAt: (step, idx) => {
        if (step === "before-op" && idx === 1) writeFileSync(aAbs, "user edit lands mid-restore");
      },
    });
  } catch (e) {
    if (e instanceof RestoreConflictError) conflict = true;
    else throw e;
  }
  expect(readFileSync(aAbs, "utf8")).toBe("user edit lands mid-restore");
  expect(conflict).toBe(true);
  expect(readFileSync(bAbs, "utf8")).toBe("b stale");
}, 20_000);
