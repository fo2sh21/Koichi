import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { addLedgerEntry, confirmLedgerEntry } from "../src/context/ledger/store.ts";
import { ledgerBreach } from "../src/graph/engine/ledger-gate.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

function setup() {
  const base = mkdtempSync(join(tmpdir(), "rt9-wt-"));
  const stateDir = join(base, "state");
  const proj = join(base, "proj");
  const prevCfg = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_USER_CONFIG = join(stateDir, "config.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(proj, "src", "legacy"), { recursive: true });
  mkdirSync(join(proj, "src", "legacy2"), { recursive: true });
  writeFileSync(join(proj, "src", "legacy", "a.ts"), "export const a = 1;\n", "utf8");
  writeFileSync(join(proj, "other.ts"), "export const b = 2;\n", "utf8");
  const db = openLog(":memory:");
  const runId = "rt9-wt";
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
  const cleanup = (): void => {
    if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = prevCfg;
    rmSync(base, { recursive: true, force: true });
  };
  return { rc, cleanup };
}

test("write targets see every inner stage of wrapped commands", () => {
  const { rc, cleanup } = setup();
  try {
    const blocked = [
      'sh -c "echo ok > /dev/null; rm src/legacy/a.ts"',
      'npx -c "echo ok; rm src/legacy/a.ts"',
      'su -c "echo ok; rm src/legacy/a.ts" root',
      'runuser -u root -c "echo ok; rm src/legacy/a.ts"',
      'sg group -c "echo ok; rm src/legacy/a.ts"',
      'bash -c "env sh -c \'rm src/legacy/a.ts\'"',
      'sh -c "rm src/legacy/a.ts"',
      'sh -c "cd src/legacy; echo ok; rm a.ts"',
      'sh -c "cd src/legacy && rm ./a.ts"',
      'env npm exec -- rm src/legacy/a.ts',
      'sh -c "(cd sub && make); rm src/legacy/a.ts"',
      'bash -c "(cd sub; ls); rm src/legacy/a.ts; echo ok"',
      'sh -c "(cd sub && make) > /dev/null; rm src/legacy/a.ts"',
      'npx -c "(cd sub && ls); rm src/legacy/a.ts"',
    ];
    const missed = blocked.filter((command) => ledgerBreach(rc, "run_cmd", { command }) === null);
    expect(missed).toEqual([]);

    const allowed = [
      "rm src/legacy2/a.ts",
      "cat src/legacy/a.ts",
      "cp src/legacy/a.ts other.ts",
      'sh -c "cd src/legacy; cat a.ts"',
      'sh -c "cd src/legacy; ls"; rm other.ts',
      'sh -c "echo ok > /dev/null; rm src/legacy2/a.ts"',
      'npx -c "echo ok; rm src/legacy2/a.ts"',
      'su -c "echo ok; cat src/legacy/a.ts" root',
    ];
    const falselyDenied = allowed.filter((command) => ledgerBreach(rc, "run_cmd", { command }) !== null);
    expect(falselyDenied).toEqual([]);
  } finally {
    cleanup();
  }
});
