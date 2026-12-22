import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { addLedgerEntry, confirmLedgerEntry } from "../src/context/ledger/store.ts";
import { ledgerBreach } from "../src/graph/engine/ledger-gate.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

function setup(confirm: boolean) {
  const base = mkdtempSync(join(tmpdir(), "rt8-path-rule-"));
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
  const runId = "rt8-path-rule";
  startRun(db, runId);
  const { entry } = addLedgerEntry(
    db,
    runId,
    { runId },
    { kind: "rule", text: "Never edit src/legacy/.", source: "user_message", seq: 1 },
  );
  if (confirm) confirmLedgerEntry(db, runId, { runId }, entry.id);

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
  return { rc, proj, cleanup };
}

describe("confirmed path rule and run_cmd writes", () => {
  test("blocks run_cmd file writes under the forbidden directory", () => {
    const { rc, proj, cleanup } = setup(true);
    try {
      const cmds = [
        "rm src/legacy/a.ts",
        "cp other.ts src/legacy/a.ts",
        "mv other.ts src/legacy/a.ts",
        "touch src/legacy/new.ts",
        "tee src/legacy/new.ts",
      ];
      for (const command of cmds) {
        const hit = ledgerBreach(rc, "run_cmd", { command });
        expect([command, hit !== null]).toEqual([command, true]);
      }
      const hit = ledgerBreach(rc, "run_cmd", { command: "rm src/legacy/a.ts" });
      expect(hit!.detail).toContain("src/legacy/a.ts");
      expect(hit!.detail).not.toContain(proj);
    } finally {
      cleanup();
    }
  });

  test("blocks rm through an inner shell script chain", () => {
    const { rc, cleanup } = setup(true);
    try {
      expect(ledgerBreach(rc, "run_cmd", { command: 'sh -c "rm src/legacy/a.ts"' })).not.toBeNull();
      expect(ledgerBreach(rc, "run_cmd", { command: 'sh -c "true && rm src/legacy/a.ts"' })).not.toBeNull();
      expect(ledgerBreach(rc, "run_cmd", { command: 'bash -c "ls src/legacy && rm src/legacy/a.ts"' })).not.toBeNull();
    } finally {
      cleanup();
    }
  });

  test("blocks relative targets when cwd is inside the forbidden directory", () => {
    const { rc, cleanup } = setup(true);
    try {
      expect(ledgerBreach(rc, "run_cmd", { command: "rm a.ts", cwd: "src/legacy" })).not.toBeNull();
      expect(ledgerBreach(rc, "run_cmd", { command: "touch new.ts", cwd: "src/legacy" })).not.toBeNull();
    } finally {
      cleanup();
    }
  });

  test("blocks moving a file out of the forbidden directory", () => {
    const { rc, cleanup } = setup(true);
    try {
      expect(ledgerBreach(rc, "run_cmd", { command: "mv src/legacy/a.ts other.ts" })).not.toBeNull();
      expect(ledgerBreach(rc, "run_cmd", { command: "mv src/legacy/a.ts src" })).not.toBeNull();
    } finally {
      cleanup();
    }
  });

  test("still allows reads, copying out, sibling prefixes and unconfirmed rules", () => {
    const { rc, cleanup } = setup(true);
    try {
      for (const command of [
        "cat src/legacy/a.ts",
        "ls src/legacy",
        "grep a src/legacy/a.ts",
        "cp src/legacy/a.ts other.ts",
        "touch src/legacy2/new.ts",
        "rm src/legacy2/a.ts",
      ]) {
        expect([command, ledgerBreach(rc, "run_cmd", { command })]).toEqual([command, null]);
      }
    } finally {
      cleanup();
    }
    const unconfirmed = setup(false);
    try {
      for (const command of ["rm src/legacy/a.ts", "cp other.ts src/legacy/a.ts", "touch src/legacy/new.ts"]) {
        expect([command, ledgerBreach(unconfirmed.rc, "run_cmd", { command })]).toEqual([command, null]);
      }
    } finally {
      unconfirmed.cleanup();
    }
  });
});
