import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readInstructionFiles } from "../src/context/instruction-files.ts";
import { confirmLedgerEntry, readLedger } from "../src/context/ledger/store.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { planFileRules } from "../src/graph/engine/ledger-hooks.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup() {
  const base = mkdtempSync(join(tmpdir(), "rt10-file-rules-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  const db = openLog(":memory:");
  startRun(db, "r1");
  const rc = {
    db,
    runId: "r1",
    opts: { codeGraph: { ledger: true }, projectRoot: root, stateDir },
  } as unknown as Parameters<typeof planFileRules>[0];
  return { root, stateDir, db, rc };
}

function activeTexts(rc: Parameters<typeof planFileRules>[0]): string[] {
  return readLedger(rc.db, { runId: rc.runId }).active.map((e) => e.text);
}

function sync(rc: Parameters<typeof planFileRules>[0]): void {
  planFileRules(rc, readInstructionFiles(rc.opts.projectRoot, { stateDir: rc.opts.stateDir }), true).commit();
}

describe("rt10 instruction file rule retirement guards", () => {
  test("truncated AGENTS.md does not retire a rule past the read cap", () => {
    const { root, rc } = setup();
    try {
      const rule = "Never force-push to main.";
      writeFileSync(join(root, "AGENTS.md"), `${rule}\n`);
      sync(rc);
      expect(activeTexts(rc)).toEqual([rule]);
      writeFileSync(join(root, "AGENTS.md"), `${"harmless project prose.\n".repeat(4000)}${rule}\n`);
      const files = readInstructionFiles(root);
      expect(files[0]?.truncated).toBe(true);
      sync(rc);
      expect(activeTexts(rc)).toContain(rule);
    } finally {
      rc.db.close();
    }
  });

  test("rules beyond the per-file add limit are not retired while still present", () => {
    const { root, rc } = setup();
    try {
      const rules = Array.from({ length: 20 }, (_, i) => `Never run forbidden command number ${i + 1}.`);
      writeFileSync(join(root, "AGENTS.md"), `${rules.join("\n")}\n`);
      sync(rc);
      expect(activeTexts(rc)).toEqual(rules);
      writeFileSync(join(root, "AGENTS.md"), `Never deploy on weekends.\n${rules.join("\n")}\n`);
      sync(rc);
      expect(activeTexts(rc)).toContain(rules[19]!);
    } finally {
      rc.db.close();
    }
  });

  test("unreadable and replaced-by-directory AGENTS.md keep active rules", () => {
    const { root, rc } = setup();
    try {
      const rule = "Never drop production tables.";
      const agents = join(root, "AGENTS.md");
      writeFileSync(agents, `${rule}\n`);
      sync(rc);
      expect(activeTexts(rc)).toEqual([rule]);
      writeFileSync(agents, Buffer.from(`${rule}\n\0`, "utf8"));
      sync(rc);
      expect(activeTexts(rc)).toContain(rule);
      renameSync(agents, join(root, "AGENTS.md.bak"));
      mkdirSync(agents);
      sync(rc);
      expect(activeTexts(rc)).toContain(rule);
    } finally {
      rc.db.close();
    }
  });

  test("deleted file still retires unconfirmed rules, confirmed rules stay", () => {
    const { root, rc } = setup();
    try {
      const rule = "Never edit generated files.";
      const kept = "Never touch production credentials.";
      const agents = join(root, "AGENTS.md");
      writeFileSync(agents, `${rule}\n${kept}\n`);
      sync(rc);
      const state = readLedger(rc.db, { runId: rc.runId });
      expect(state.active.map((e) => e.text)).toEqual([rule, kept]);
      const confirmed = state.active.find((e) => e.text === kept)!;
      confirmLedgerEntry(rc.db, rc.runId, { runId: rc.runId }, confirmed.id);
      unlinkSync(agents);
      sync(rc);
      expect(activeTexts(rc)).toEqual([kept]);
      writeFileSync(agents, `${rule}\n`);
      sync(rc);
      expect(activeTexts(rc)).toContain(rule);
    } finally {
      rc.db.close();
    }
  });
});
