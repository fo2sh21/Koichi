import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { addLedgerEntry, confirmLedgerEntry } from "../src/context/ledger/store.ts";
import { ledgerBreach } from "../src/graph/engine/ledger-gate.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

function setup() {
  const base = mkdtempSync(join(tmpdir(), "rt9-b3-"));
  const stateDir = join(base, "state");
  const proj = join(base, "proj");
  const prevCfg = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_USER_CONFIG = join(stateDir, "config.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(proj, "src", "legacy"), { recursive: true });
  mkdirSync(join(proj, "src", "other"), { recursive: true });
  writeFileSync(join(proj, "src", "legacy", "a.ts"), "export const a = 1;\n", "utf8");
  writeFileSync(join(proj, "src", "other", "b.ts"), "export const b = 2;\n", "utf8");

  const db = openLog(":memory:");
  const runId = "rt9-b3";
  startRun(db, runId);
  const { entry } = addLedgerEntry(db, runId, { runId }, { kind: "rule", text: "Never edit src/legacy/.", source: "user_message", seq: 1 });
  confirmLedgerEntry(db, runId, { runId }, entry.id);

  const reg = defaultRegistry();
  const rc = {
    db,
    runId,
    opts: { projectRoot: proj, stateDir, mode: "build" as const, registry: reg },
    activeSubgraphs: [],
    currentEnvelope: { allowedTools: [...reg.tools.keys()] },
  } as any;
  const cleanup = () => {
    db.close();
    if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = prevCfg;
    rmSync(base, { recursive: true, force: true });
  };
  return { rc, cleanup };
}

test("rt9 #404: confirmed path rule blocks delete_path and move_path on a parent directory of the protected path", () => {
  const { rc, cleanup } = setup();
  try {
    const delParent = ledgerBreach(rc, "delete_path", { path: "src", recursive: true });
    const moveParent = ledgerBreach(rc, "move_path", { from: "src", to: "src_moved" });
    const delAbs = ledgerBreach(rc, "delete_path", { path: join(rc.opts.projectRoot, "src"), recursive: true });
    const moveTrailing = ledgerBreach(rc, "move_path", { from: "src/", to: "src_moved" });
    expect({
      deleteParentBlocked: delParent !== null,
      moveParentBlocked: moveParent !== null,
      deleteAbsBlocked: delAbs !== null,
      moveTrailingBlocked: moveTrailing !== null,
    }).toEqual({
      deleteParentBlocked: true,
      moveParentBlocked: true,
      deleteAbsBlocked: true,
      moveTrailingBlocked: true,
    });
  } finally {
    cleanup();
  }
});

test("rt9 #404: sibling folder, plain file and unrelated move stay allowed", () => {
  const { rc, cleanup } = setup();
  try {
    expect(ledgerBreach(rc, "delete_path", { path: "src/other", recursive: true })).toBeNull();
    expect(ledgerBreach(rc, "delete_path", { path: "src/other/b.ts" })).toBeNull();
    expect(ledgerBreach(rc, "move_path", { from: "src/other", to: "moved_other" })).toBeNull();
    expect(ledgerBreach(rc, "move_path", { from: "src/other/b.ts", to: "b.ts" })).toBeNull();
    expect(ledgerBreach(rc, "write_file", { path: "src/other/c.ts", content: "x" })).toBeNull();
  } finally {
    cleanup();
  }
});
