import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addLedgerEntry, confirmLedgerEntry } from "../src/context/ledger/store.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { ledgerBreach } from "../src/graph/engine/ledger-gate.ts";
import { runCmdWriteTargetDetails } from "../src/tools/run_cmd/write-targets.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

test("write targets resolve subshell stages and wrapper directory flags", () => {
  const base = mkdtempSync(join(tmpdir(), "rt10-b4-"));
  const stateDir = join(base, "state");
  const proj = join(base, "proj");
  const prevCfg = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_USER_CONFIG = join(stateDir, "config.json");
  try {
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(proj, "src", "legacy"), { recursive: true });
    mkdirSync(join(proj, "sub"), { recursive: true });
    writeFileSync(join(proj, "src", "legacy", "a.ts"), "export const a = 1;\n", "utf8");
    const reg = defaultRegistry();
    const db = openLog(":memory:");
    const runId = "rt10-b4";
    startRun(db, runId, {});
    const { entry } = addLedgerEntry(db, runId, { runId }, { kind: "rule", text: "Never edit src/legacy/.", source: "user_message", seq: 1 });
    confirmLedgerEntry(db, runId, { runId }, entry.id);
    const rc = { db, runId, opts: { projectRoot: proj, registry: reg } };

    const missed: string[] = [];
    for (const command of [
      `sh -c "cd src/legacy; (rm a.ts)"`,
      `sh -c "(cd src/legacy && rm a.ts)"`,
      `pwsh -NoP -Command "(cd src/legacy; echo (date); rm a.ts)"`,
      `sh -c "cd src/legacy && (cd .. && (cd ..) && ls); rm a.ts"`,
      `env -C src/legacy rm a.ts`,
      `env --chdir=src/legacy touch new.ts`,
      `sudo -D src/legacy rm a.ts`,
      `sudo --chdir=src/legacy rm a.ts`,
      `start /d src/legacy rm a.ts`,
      `pwsh -NoP -Command "Set-Location src/legacy; Remove-Item a.ts"`,
      `pwsh -NoP -Command "Set-Location -Path src/legacy; Remove-Item a.ts"`,
    ]) {
      if (ledgerBreach(rc, "run_cmd", { command }) === null) missed.push(command);
    }
    expect(missed).toEqual([]);

    for (const command of [
      "bun test",
      "bun run build",
      'node -e "console.log(1)"',
      "(cd sub && ls)",
      "git -C . status",
      "env -C sub ls",
      "sudo -D sub ls",
      "start /d sub dir",
      'pwsh -NoP -Command "Set-Location sub; Get-ChildItem"',
    ]) {
      expect(ledgerBreach(rc, "run_cmd", { command }), command).toBeNull();
    }

    expect(runCmdWriteTargetDetails({ command: `sh -c 'cd $DIR; rm a.ts'` }, proj)).toEqual([]);
    expect(runCmdWriteTargetDetails({ command: `env -C $DIR rm a.ts` }, proj)).toEqual([]);
    expect(runCmdWriteTargetDetails({ command: `pwsh -Command 'Set-Location $dir; Remove-Item a.ts'` }, proj)).toEqual([]);
  } finally {
    if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = prevCfg;
    rmSync(base, { recursive: true, force: true });
  }
});
