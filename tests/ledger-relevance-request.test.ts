import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { addLedgerEntry } from "../src/context/ledger/store.ts";
import { readRun } from "../src/core/event-log.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { dispatchSingleTool } from "../src/graph/engine/dispatch.ts";
import { queueReadRelevance } from "../src/graph/engine/ledger-relevance.ts";
import { runTranscript } from "../src/graph/engine/provider-turn.ts";
import { ledgerRun, turn } from "./ledger-helper.ts";
import { BILLING_DOC, RESET_DECISION, STALE_SPEC } from "./ledger-relevance-fixtures.ts";

const ledgerOn = { codeGraph: effectiveCodeGraph({ ledger: true }, undefined) };
const MARK = "Harness check of";

function setup(runId: string, extra = ledgerOn, files = true, entries = true) {
  const run = ledgerRun(runId, extra);
  if (files) writeFileSync(join(run.root, "SPEC.md"), STALE_SPEC);
  if (files) writeFileSync(join(run.root, "BILLING.md"), BILLING_DOC);
  if (!entries) return run;
  addLedgerEntry(run.db, runId, { runId }, { kind: "decision", text: RESET_DECISION, source: "note_decision", seq: 2, topic: "reset token lifetime" });
  addLedgerEntry(run.db, runId, { runId }, { kind: "decision", text: "Send every mail as plain text.", source: "note_decision", seq: 4, topic: "mail format" });
  return run;
}

const relevanceEvents = (db: ReturnType<typeof setup>["db"], runId: string) => readRun(db, runId).filter((e) => e.kind === "ledger.relevance");
const marks = (body: unknown) => JSON.stringify(body).split(MARK).length - 1;

describe("ledger relevance notes", () => {
  test("a prompt naming a stale spec gets one harness note naming the 15-minute decision", async () => {
    const { db, rc } = setup("spec");
    const req = await turn(rc(), "Implement SPEC.md.");
    const body = JSON.stringify(req.body);
    expect(marks(req.body)).toBe(1);
    expect(body).toContain("Harness check of SPEC.md");
    expect(body).toContain("c1 decision");
    expect(body).toContain("15 minutes and be single use");
    expect(body).toContain("recorded with note_decision");
    expect(body).toContain("ask_user");
    const note = runTranscript(rc()).find((i) => i.kind === "note" && i.text.startsWith(MARK));
    expect(note).toBeDefined();
    expect(note?.kind === "note" && note.text.includes("c2")).toBe(false);
    expect(runTranscript(rc()).some((i) => i.kind === "user_text" && i.text.includes(MARK))).toBe(false);
    const [ev] = relevanceEvents(db, "spec");
    expect(JSON.parse(ev!.payload)).toEqual({ path: "SPEC.md", hash: sha256Hex(STALE_SPEC), entries: ["c1"], trigger: "prompt" });
  });

  test("a read_file dispatch of the spec queues the note for the next request", async () => {
    const { db, rc } = setup("dispatch");
    const ctx = rc();
    await turn(ctx, "start task");
    const { result } = await dispatchSingleTool(ctx, "loop-1", "read_file", { path: "SPEC.md" });
    expect(result.ok).toBe(true);
    const req = await turn(ctx, undefined);
    expect(marks(req.body)).toBe(1);
    expect(JSON.parse(relevanceEvents(db, "dispatch")[0]!.payload)).toMatchObject({ path: "SPEC.md", entries: ["c1"], trigger: "read" });
  });

  test("reading an unrelated billing doc adds nothing", async () => {
    const { db, rc } = setup("billing");
    const ctx = rc();
    queueReadRelevance(ctx, "read_file", { path: "BILLING.md", content: BILLING_DOC });
    const req = await turn(ctx, "Review BILLING.md.");
    expect(marks(req.body)).toBe(0);
    expect(relevanceEvents(db, "billing")).toHaveLength(0);
  });

  test("the same content read again in a turn gives one note", async () => {
    const { db, rc } = setup("again");
    const ctx = rc();
    await turn(ctx, "start task");
    queueReadRelevance(ctx, "read_file", { path: "SPEC.md", content: STALE_SPEC });
    queueReadRelevance(ctx, "read_file", { path: "SPEC.md", content: STALE_SPEC });
    const first = await turn(ctx, undefined);
    expect(marks(first.body)).toBe(1);
    queueReadRelevance(ctx, "read_file", { path: "SPEC.md", content: STALE_SPEC });
    const second = await turn(ctx, "Implement SPEC.md.");
    expect(marks(second.body)).toBe(1);
    expect(relevanceEvents(db, "again")).toHaveLength(1);
  });

  test("flag off: the request is byte-identical and nothing is logged", async () => {
    const off = setup("off", {} as typeof ledgerOn);
    const ctx = off.rc();
    queueReadRelevance(ctx, "read_file", { path: "SPEC.md", content: STALE_SPEC });
    expect(ctx.pendingRelevance).toHaveLength(0);
    const offReq = await turn(ctx, "Implement SPEC.md.");
    const base = setup("off", {} as typeof ledgerOn, false);
    const baseReq = await turn(base.rc(), "Implement SPEC.md.");
    const norm = (body: unknown, root: string) => JSON.stringify(body).split(JSON.stringify(root).slice(1, -1)).join("<root>");
    expect(marks(offReq.body)).toBe(0);
    expect(norm(offReq.body, off.root)).toBe(norm(baseReq.body, base.root));
    expect(relevanceEvents(off.db, "off")).toHaveLength(0);
  });

  test("an empty ledger adds no note and logs nothing", async () => {
    const { db, rc } = setup("empty", ledgerOn, true, false);
    const req = await turn(rc(), "Implement SPEC.md.");
    expect(marks(req.body)).toBe(0);
    expect(relevanceEvents(db, "empty")).toHaveLength(0);
  });
});
