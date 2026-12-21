import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { readLedger } from "../src/context/ledger/store.ts";
import { readRun } from "../src/core/event-log.ts";
import { sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider } from "../src/providers/stub.ts";
import { ledgerRun, turn } from "./ledger-helper.ts";

const opts = {
  codeGraph: effectiveCodeGraph({ ledger: true }, undefined),
  profile: { ...OPENCODE_GO, passBack: "none" as const, instructionFiles: "pair" as const, governor: { effectiveWindow: 100_000 } },
};

describe("rt6-constraint-sync", () => {
  test("a failed provider turn logs no instruction-file rule events", async () => {
    const { db, rc, root } = ledgerRun("sync-fail", opts);
    writeFileSync(join(root, "AGENTS.md"), "Never push to main.\n");
    const provider = createStubProvider(() => [{ type: "error", kind: "auth", message: "bad key", fallbackEligible: false, attempts: 1 }]);
    await expect(sendModelTurn(rc(), provider, "loop-1", "hi", AbortSignal.timeout(10_000))).rejects.toThrow();
    expect(readRun(db, "sync-fail").filter((e) => e.kind === "constraint.added" || e.kind === "constraint.retired")).toEqual([]);
    expect(readLedger(db, { runId: "sync-fail" }).active).toEqual([]);
  });

  test("a successful turn still adds the rule and sends it to the model", async () => {
    const { db, rc, root } = ledgerRun("sync-ok", opts);
    writeFileSync(join(root, "AGENTS.md"), "Never push to main.\n");
    const req = await turn(rc(), "hi");
    expect(JSON.stringify(req.body.messages)).toContain("Never push to main.");
    expect(readLedger(db, { runId: "sync-ok" }).active.map((e) => e.text)).toEqual(["Never push to main."]);
  });
});
