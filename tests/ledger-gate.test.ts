import { describe, expect, test } from "bun:test";
import { addLedgerEntry, confirmLedgerEntry } from "../src/context/ledger/store.ts";
import { checkProposal } from "../src/graph/engine/batch-plan.ts";
import { applyLedgerRules } from "../src/graph/engine/ledger-gate.ts";
import { ledgerRun } from "./ledger-helper.ts";

function blocked(db: ReturnType<typeof ledgerRun>["db"], runId: string) {
  return db.query("SELECT kind, actor, payload FROM events WHERE run_id = ? AND kind = 'constraint.blocked'").all(runId) as {
    kind: string;
    actor: string;
    payload: string;
  }[];
}

function confirmedRule(db: ReturnType<typeof ledgerRun>["db"], runId: string, text: string) {
  const scope = { runId };
  const added = addLedgerEntry(db, runId, scope, { kind: "rule", text, source: "user_message", seq: 1 });
  confirmLedgerEntry(db, runId, scope, added.entry.id);
  return added.entry.id;
}

describe("ledger gate", () => {
  test("confirmed npm rule denies run_cmd and logs one kernel event", () => {
    const runId = "gate-npm";
    const { db, rc } = ledgerRun(runId);
    const id = confirmedRule(db, runId, "Never run npm or npx here.");
    const ctx = rc();
    const out = applyLedgerRules(ctx, { verdict: "allow", reason: "x" }, { nodeId: "n", toolName: "run_cmd", args: { command: "npm install" }, proposalId: () => undefined });
    expect(out.verdict).toBe("deny");
    expect(out.reason).toContain(id);
    const rows = blocked(db, runId);
    expect(rows.length).toBe(1);
    expect(rows[0]!.actor).toBe("kernel");
  });

  test("unconfirmed rule changes nothing and logs nothing", () => {
    const runId = "gate-unconfirmed";
    const { db, rc } = ledgerRun(runId);
    addLedgerEntry(db, runId, { runId }, { kind: "rule", text: "Never run npm or npx here.", source: "user_message", seq: 1 });
    const ctx = rc();
    const verdict = { verdict: "allow" as const, reason: "x" };
    const out = applyLedgerRules(ctx, verdict, { nodeId: "n", toolName: "run_cmd", args: { command: "npm install" }, proposalId: () => undefined });
    expect(out).toEqual(verdict);
    expect(blocked(db, runId).length).toBe(0);
  });

  test("confirmed path rule denies under the dir but not its sibling", () => {
    const runId = "gate-path";
    const { db, rc } = ledgerRun(runId);
    confirmedRule(db, runId, "Never edit anything under src/legacy/.");
    const ctx = rc();
    const denied = applyLedgerRules(ctx, { verdict: "allow", reason: "x" }, { nodeId: "n", toolName: "write_file", args: { path: "src/legacy/a.ts", content: "x" }, proposalId: () => undefined });
    expect(denied.verdict).toBe("deny");
    const kept = { verdict: "allow" as const, reason: "x" };
    expect(applyLedgerRules(ctx, kept, { nodeId: "n", toolName: "write_file", args: { path: "src/legacy-v2/a.ts", content: "x" }, proposalId: () => undefined })).toEqual(kept);
  });

  test("an existing deny passes through with no event", () => {
    const runId = "gate-deny";
    const { db, rc } = ledgerRun(runId);
    confirmedRule(db, runId, "Never run npm or npx here.");
    const ctx = rc();
    const verdict = { verdict: "deny" as const, reason: "already" };
    const out = applyLedgerRules(ctx, verdict, { nodeId: "n", toolName: "run_cmd", args: { command: "npm install" }, proposalId: () => undefined });
    expect(out).toEqual(verdict);
    expect(blocked(db, runId).length).toBe(0);
  });

  test("a confirmed decision never blocks", () => {
    const runId = "gate-decision";
    const { db, rc } = ledgerRun(runId);
    const scope = { runId };
    const added = addLedgerEntry(db, runId, scope, { kind: "decision", text: "Never run npm or npx here.", source: "note_decision", seq: 1 });
    confirmLedgerEntry(db, runId, scope, added.entry.id);
    const ctx = rc();
    const verdict = { verdict: "allow" as const, reason: "x" };
    expect(applyLedgerRules(ctx, verdict, { nodeId: "n", toolName: "run_cmd", args: { command: "npm install" }, proposalId: () => undefined })).toEqual(verdict);
    expect(blocked(db, runId).length).toBe(0);
  });

  test("checkProposal denies the confirmed npm rule", () => {
    const runId = "gate-proposal";
    const { db, rc } = ledgerRun(runId);
    confirmedRule(db, runId, "Never run npm or npx here.");
    const out = checkProposal(rc(), "run_cmd", { command: "npm install" });
    expect(out.verdict).toBe("deny");
    expect(out.reason).toContain("blocked by confirmed rule c1");
    expect(blocked(db, runId).length).toBe(0);
  });
});
