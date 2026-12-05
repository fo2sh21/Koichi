import { afterAll, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { storeBlob } from "../src/core/state-dir.ts";
import { applyJournal, RestoreConflictError } from "../src/core/store/restore-apply.ts";
import { newJournalId, writeJournal, type RestoreJournal } from "../src/core/store/restore-journal.ts";
import { cleanup, scratch } from "./torture/fixtures.ts";

afterAll(cleanup);

test("#175: a conflict abort never undoes a file the user edited after the restore wrote it", () => {
  const s = scratch("rt1-175");
  const h = (t: string) => storeBlob(s.stateDir, t);
  writeFileSync(join(s.root, "a.txt"), "a before");
  writeFileSync(join(s.root, "b.txt"), "b before");
  writeFileSync(join(s.root, "c.txt"), "c before");
  const j: RestoreJournal = {
    v: 1,
    id: newJournalId(),
    runId: "run-rt1-175",
    rootReal: s.root,
    caseInsensitive: false,
    preRestoreTree: null,
    targetTree: null,
    ops: [
      { kind: "write", path: "a.txt", before: h("a before"), after: h("a after") },
      { kind: "write", path: "b.txt", before: h("b before"), after: h("b after") },
      { kind: "write", path: "c.txt", before: h("c before"), after: h("c after") },
    ],
    state: "prepared",
    createdAtMs: Date.now(),
  };
  writeJournal(s.stateDir, j);
  let err: unknown;
  try {
    applyJournal(s.stateDir, { ...j }, {
      crashAt: (step, i) => {
        if (step !== "before-op" || i !== 2) return;
        writeFileSync(join(s.root, "a.txt"), "the user's edit");
        writeFileSync(join(s.root, "c.txt"), "also changed");
      },
    });
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(RestoreConflictError);
  expect((err as RestoreConflictError).paths).toEqual(["c.txt", "a.txt"]);
  expect(readFileSync(join(s.root, "a.txt"), "utf8")).toBe("the user's edit");
  expect(readFileSync(join(s.root, "b.txt"), "utf8")).toBe("b before");
  expect(readFileSync(join(s.root, "c.txt"), "utf8")).toBe("also changed");
});
