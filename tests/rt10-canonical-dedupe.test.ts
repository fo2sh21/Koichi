import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addLedgerEntry, confirmLedgerEntry } from "../src/context/ledger/store.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { ledgerBreach } from "../src/graph/engine/ledger-gate.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

test("duplicate operands and canonical lookups stay fast and keep ledger decisions", () => {
  const base = mkdtempSync(join(tmpdir(), "rt10-b3-"));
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
    const runId = "rt10-b3";
    startRun(db, runId, {});
    const { entry } = addLedgerEntry(db, runId, { runId }, { kind: "rule", text: "Never edit src/legacy/.", source: "user_message", seq: 1 });
    confirmLedgerEntry(db, runId, { runId }, entry.id);
    const rc = { db, runId, opts: { projectRoot: proj, registry: reg } };

    const slow: Record<string, number> = {};
    const commands: [string, string][] = [
      ["find-delete", "find " + "dir ".repeat(1900) + "-delete"],
      ["rm-rf", "rm -rf " + "f ".repeat(3900)],
      ["mv", "mv " + "f ".repeat(3900) + "dst"],
      ["git-C", "git " + "-C . ".repeat(1500) + "status"],
      ["rm-unique", "rm -rf " + Array.from({ length: 1200 }, (_, i) => `f${i} `).join("")],
    ];
    for (const [label, command] of commands) {
      expect(command.length).toBeLessThanOrEqual(8000);
      const t0 = performance.now();
      ledgerBreach(rc, "run_cmd", { command });
      check("run_cmd", { command }, { registry: reg, mode: "build", projectRoot: proj, stateDir });
      const elapsed = performance.now() - t0;
      if (elapsed >= 1500) slow[label] = Math.round(elapsed);
    }
    expect(slow).toEqual({});

    expect(ledgerBreach(rc, "run_cmd", { command: "rm -rf src/legacy/a.ts" })).not.toBeNull();
    expect(ledgerBreach(rc, "run_cmd", { command: "rm -rf " + "src/legacy/a.ts ".repeat(200) })).not.toBeNull();

    for (const command of ["bun test", "bun run build", 'node -e "console.log(1)"', "(cd sub && ls)", "git -C . status"]) {
      expect(ledgerBreach(rc, "run_cmd", { command }), command).toBeNull();
    }
  } finally {
    if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = prevCfg;
    rmSync(base, { recursive: true, force: true });
  }
});
