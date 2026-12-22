import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { renderLedger } from "../src/context/ledger/ledger.ts";
import { addLedgerEntry, proposeLedgerEntry, readLedger } from "../src/context/ledger/store.ts";
import { openLog, scrubSecrets, startRun } from "../src/core/event-log.ts";
import { runLedgerCommand } from "../src/daemon/sessions/ledger-commands.ts";
import { ledgerList } from "../src/daemon/sessions/ledger-methods.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { REGISTRY } from "../src/protocol/registry.ts";

const NOTE = "(no longer in AGENTS.md; stays until you answer the proposal)";

function withProject(fn: (deps: SessionDeps, sid: string, turnRun: string, root: string, db: ReturnType<typeof openLog>) => void): void {
  const base = mkdtempSync(join(tmpdir(), "rt8m-c04-"));
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  const db = openLog(":memory:");
  try {
    const sessions = new SessionStore(db);
    const sid = sessions.create({ projectRoot: root, mode: "build" }).sessionId;
    const turnRun = sessions.beginTurn(sid).runId;
    startRun(db, turnRun);
    fn({ db, sessions, stateDir } as unknown as SessionDeps, sid, turnRun, root, db);
  } finally {
    db.close();
    rmSync(base, { recursive: true, force: true });
  }
}

describe("#384: client-visible marker for a deleted instruction-file rule while a proposal is open", () => {
  test("/rules and ledger.list mark the stale active rule without changing the model ledger", () => {
    withProject((deps, sid, turnRun, root, db) => {
      writeFileSync(join(root, "AGENTS.md"), "Never push to main.\nAlways run tests.\n", "utf8");
      const scope = { runId: turnRun };
      addLedgerEntry(db, turnRun, scope, {
        kind: "rule",
        text: "Never push to main.",
        source: "instruction_file",
        seq: 4,
        path: "AGENTS.md",
      });
      const proposal = proposeLedgerEntry(
        db,
        turnRun,
        scope,
        { kind: "rule", text: "Never delete logs.", seq: 5, path: "AGENTS.md" },
        "instruction_file",
      )!;
      writeFileSync(join(root, "AGENTS.md"), "Always run tests.\nNever delete logs.\n", "utf8");

      const rules = runLedgerCommand(db, sid, "rules", "");
      expect(rules).toContain(NOTE);
      expect(rules).toContain('c1 rule: "Never push to main."');

      const listed = ledgerList(deps, { sessionId: sid });
      expect(REGISTRY["ledger.list"]!.result!.safeParse(listed).success).toBe(true);
      const active = listed.entries.find((e) => e.id === "c1")!;
      expect(active).toMatchObject({ id: "c1", stale: true, note: NOTE });
      const open = listed.entries.find((e) => e.id === proposal.id)!;
      expect(open).toMatchObject({ id: proposal.id, proposed: true });
      expect("note" in open).toBe(false);
      expect("stale" in open).toBe(false);

      const state = readLedger(db, scope);
      expect(state.active.map((e) => e.text)).toEqual(["Never push to main."]);
      expect(renderLedger(state.active)).not.toContain("no longer in");
    });
  });

  test("no marker when the text is still in the file, is confirmed, or no proposal from that file is open", () => {
    withProject((deps, sid, turnRun, root, db) => {
      const scope = { runId: turnRun };
      writeFileSync(join(root, "AGENTS.md"), "Never push to main.\nAlways run tests.\n", "utf8");
      addLedgerEntry(db, turnRun, scope, {
        kind: "rule",
        text: "Never push to main.",
        source: "instruction_file",
        seq: 4,
        path: "AGENTS.md",
      });
      proposeLedgerEntry(
        db,
        turnRun,
        scope,
        { kind: "rule", text: "Never delete logs.", seq: 5, path: "AGENTS.md" },
        "instruction_file",
      );
      // File changed, but the active rule's text is still present: no marker.
      writeFileSync(join(root, "AGENTS.md"), "Never push to main.\nAlways run tests.\nNever delete logs.\n", "utf8");
      expect(runLedgerCommand(db, sid, "rules", "")).not.toContain(NOTE);
      expect(ledgerList(deps, { sessionId: sid }).entries.find((e) => e.id === "c1")).not.toHaveProperty("note");

      // Text removed while the same-file proposal is open: marker appears.
      writeFileSync(join(root, "AGENTS.md"), "Always run tests.\n", "utf8");
      expect(runLedgerCommand(db, sid, "rules", "")).toContain(NOTE);
      // Once the proposal is dismissed there is no open proposal, so the marker goes away.
      runLedgerCommand(db, sid, "retire", "c2");
      expect(runLedgerCommand(db, sid, "rules", "")).not.toContain(NOTE);
      expect(ledgerList(deps, { sessionId: sid }).entries.find((e) => e.id === "c1")).not.toHaveProperty("note");
    });
  });

  test("confirmed instruction-file rules are not marked", () => {
    withProject((deps, sid, turnRun, root, db) => {
      const scope = { runId: turnRun };
      writeFileSync(join(root, "AGENTS.md"), "Never push to main.\n", "utf8");
      addLedgerEntry(db, turnRun, scope, {
        kind: "rule",
        text: "Never push to main.",
        source: "instruction_file",
        seq: 4,
        path: "AGENTS.md",
        confirmed: true,
      });
      proposeLedgerEntry(
        db,
        turnRun,
        scope,
        { kind: "rule", text: "Never delete logs.", seq: 5, path: "AGENTS.md" },
        "instruction_file",
      );
      writeFileSync(join(root, "AGENTS.md"), "Never delete logs.\n", "utf8");
      expect(runLedgerCommand(db, sid, "rules", "")).not.toContain(NOTE);
      expect(ledgerList(deps, { sessionId: sid }).entries.find((e) => e.id === "c1")).not.toHaveProperty("note");
    });
  });

  test("no marker for a rule stored with its home path scrubbed, or for a file read only in part", () => {
    withProject((deps, sid, turnRun, root, db) => {
      const scope = { runId: turnRun };
      const rule = `Never write to ${join(homedir(), "notes")}.`;
      const stored = String(scrubSecrets(rule));
      expect(stored).not.toBe(rule);
      addLedgerEntry(db, turnRun, scope, { kind: "rule", text: stored, source: "instruction_file", seq: 4, path: "AGENTS.md" });
      proposeLedgerEntry(db, turnRun, scope, { kind: "rule", text: "Never delete logs.", seq: 5, path: "AGENTS.md" }, "instruction_file");
      const marked = () => ledgerList(deps, { sessionId: sid }).entries.find((e) => e.id === "c1")!.stale === true;

      writeFileSync(join(root, "AGENTS.md"), `${rule}\n`, "utf8");
      expect(marked()).toBe(false);
      writeFileSync(join(root, "AGENTS.md"), "x\n".repeat(400_000), "utf8");
      expect(marked()).toBe(false);
      writeFileSync(join(root, "AGENTS.md"), "Always run tests.\n", "utf8");
      expect(marked()).toBe(true);
    });
  });
});
