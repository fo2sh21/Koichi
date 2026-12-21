import { describe, expect, test } from "bun:test";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { readLedger } from "../src/context/ledger/store.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { appendUserDenial } from "../src/graph/engine/ask-user.ts";

describe("rt6 denial reason is not pinned as a standing rule", () => {
  test("appendUserDenial note for a single denied call is not recorded as a permanent session rule", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r-09");
      const rc = {
        db,
        runId: "r-09",
        opts: { codeGraph: effectiveCodeGraph(undefined, undefined), projectRoot: "." },
        transcript: null,
      } as any;
      appendUserDenial(rc, "call-1", "Don't delete src/tmp.ts.");
      expect(readLedger(db, { runId: "r-09" }).active).toEqual([]);
    } finally {
      db.close();
    }
  });
});
