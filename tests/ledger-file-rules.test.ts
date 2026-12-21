import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { readLedger } from "../src/context/ledger/store.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { ledgerCopies, ledgerRun, turn } from "./ledger-helper.ts";

const opts = {
  codeGraph: effectiveCodeGraph({ ledger: true }, undefined),
  profile: { ...OPENCODE_GO, passBack: "none" as const, instructionFiles: "pair" as const, governor: { effectiveWindow: 100_000 } },
};

describe("rules from instruction files", () => {
  test("added from AGENTS.md with file provenance and retired when the line goes", async () => {
    const { db, rc, root } = ledgerRun("files", opts);
    writeFileSync(join(root, "AGENTS.md"), "# Rules\n- Never add Co-Authored-By lines.\n- Keep files small.\n- Always run the typecheck.\n");
    await turn(rc(), "start task");
    const texts = () => readLedger(db, { runId: "files" }).active.map((e) => `${e.source}:${e.path}:${e.text}`);
    expect(texts()).toEqual(["instruction_file:AGENTS.md:Never add Co-Authored-By lines.", "instruction_file:AGENTS.md:Always run the typecheck."]);
    const second = await turn(rc(), undefined);
    const pinned = JSON.stringify(ledgerCopies(second));
    expect(pinned).toContain("from the project file AGENTS.md");
    expect(pinned).not.toContain("set by the user");

    writeFileSync(join(root, "AGENTS.md"), "# Rules\n- Always run the typecheck.\n");
    await turn(rc(), "I trimmed AGENTS.md, carry on.");
    expect(texts()).toEqual(["instruction_file:AGENTS.md:Always run the typecheck."]);
  });

  test("a file can't retire a user rule", async () => {
    const { db, rc, root } = ledgerRun("files-user", opts);
    writeFileSync(join(root, "AGENTS.md"), "plain notes\n");
    await turn(rc(), "Never push to main.");
    await turn(rc(), undefined);
    expect(readLedger(db, { runId: "files-user" }).active.map((e) => e.text)).toEqual(["Never push to main."]);
  });
});
