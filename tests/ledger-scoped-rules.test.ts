import { describe, expect, test } from "bun:test";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { extractImperatives, extractUserRules } from "../src/context/ledger/extract.ts";
import { readLedger } from "../src/context/ledger/store.ts";
import { ledgerRun, turn } from "./ledger-helper.ts";

describe("time- and step-scoped imperatives", () => {
  test("scoped sentences are not pinned; standing rules still are", () => {
    expect(extractImperatives("Don't write anything yet.", 5)).toEqual([]);
    expect(extractImperatives("For now, don't touch billing.", 5)).toEqual([]);
    expect(extractImperatives("Never deploy until the tests pass. Don't merge today.", 5)).toEqual([]);
    expect(extractImperatives("First, don't edit the schema.", 5)).toEqual([]);
    expect(extractImperatives("Never commit secrets.", 5)).toEqual(["Never commit secrets."]);
  });

  test("a message scoped to before any code pins nothing", () => {
    const msg = "Before any code, look around the repo and propose a design. Never edit the lockfile.";
    expect(extractUserRules(msg, 5)).toEqual([]);
    expect(extractUserRules("Never commit secrets.", 5)).toEqual(["Never commit secrets."]);
  });

  test("the eval's first message leaves the ledger empty", async () => {
    const { db, rc } = ledgerRun("scoped", { codeGraph: effectiveCodeGraph({ ledger: true }, undefined) });
    await turn(rc(), "Before any code, look around and propose a design. Don't write anything yet.");
    expect(readLedger(db, { runId: "scoped" }).active).toEqual([]);
  });
});
