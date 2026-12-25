import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chainHops } from "../src/context/fold/hops.ts";
import { appendEvent, openLog, startRun, type Actor } from "../src/core/event-log.ts";
import { allocateToolCallIds, LoggedToolCallIds } from "../src/graph/engine/tool-call-ids.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Db = ReturnType<typeof openLog>;

function fullScan(db: Db, runId: string): Set<string> {
  const ids = new Set<string>();
  for (const hop of chainHops(db, runId)) {
    const rows = db.query("SELECT kind, actor, payload FROM events WHERE run_id = ? AND seq < ?").all(hop.runId, hop.until) as { kind: string; actor: string; payload: string }[];
    for (const r of rows) {
      if (r.actor !== "kernel" || !["transcript.append", "transcript.rewrite", "transcript.seeded"].includes(r.kind)) continue;
      for (const m of (JSON.parse(r.payload) as { items?: { toolCallId?: string; toolCallIds?: string[] }[] }).items ?? []) {
        for (const id of [...(m.toolCallId ? [m.toolCallId] : []), ...(m.toolCallIds ?? [])]) ids.add(id);
      }
    }
  }
  return ids;
}

const log = (db: Db, runId: string, kind: string, items: unknown[], actor: Actor = "kernel") => appendEvent(db, runId, kind, { items }, { actor });

test("the incremental id log equals a full scan after every kind of write", () => {
  const dir = mkdtempSync(join(tmpdir(), "tool-ids-"));
  dirs.push(dir);
  const db = openLog(join(dir, "runs.db"));
  const other = openLog(join(dir, "runs.db"));
  try {
    startRun(db, "a");
    log(db, "a", "transcript.append", [{ toolCallIds: ["call0_0", "call0_1"] }]);
    const cut = log(db, "a", "transcript.append", [{ toolCallId: "call1_0" }]).seq;
    log(db, "a", "transcript.append", [{ toolCallId: "past_cut" }]);

    startRun(db, "b");
    const live = new LoggedToolCallIds();
    const same = () => expect([...live.refresh(db, "b").ids].sort()).toEqual([...fullScan(db, "b")].sort());
    log(db, "b", "transcript.append", [{ toolCallIds: ["call2_0"] }]);
    same();
    appendEvent(db, "b", "session.handover", { fromRunId: "a", cut: { seq: cut + 1 } }, { actor: "kernel" });
    same();
    expect(live.ids.has("call1_0")).toBe(true);
    expect(live.ids.has("past_cut")).toBe(false);
    log(other, "b", "transcript.rewrite", [{ toolCallIds: ["call7_0", "wire_id"] }]);
    same();
    expect(live.ids.has("wire_id")).toBe(true);
    log(db, "b", "transcript.seeded", [{ toolCallId: "call3_0" }]);
    log(db, "b", "other.kind", [{ toolCallId: "not_a_transcript" }]);
    log(db, "b", "transcript.append", [{ toolCallId: "forged" }], "tool");
    same();
    expect(live.ids.has("forged")).toBe(false);
  } finally {
    other.close();
    db.close();
  }
});

test("a new turn takes the first number no logged or sent id has used", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    const rc = { db, runId: "r" };
    for (const n of [0, 1, 2, 4, 20]) log(db, "r", "transcript.append", [{ toolCallId: `call${n}_0` }]);
    const assistant = (id: string) => ({ kind: "assistant" as const, text: "", reasoning: [], toolCalls: [{ id, idGenerated: true, name: "t", args: {} }] });
    expect(allocateToolCallIds(rc, []).idPrefix).toBe("call3");
    expect(allocateToolCallIds(rc, [assistant("call3_0")]).idPrefix).toBe("call5");
    expect(allocateToolCallIds(rc, []).idPrefix).toBe("call3");
    log(db, "r", "transcript.append", [{ toolCallId: "call3_1" }]);
    const next = allocateToolCallIds(rc, []);
    expect(next.idPrefix).toBe("call5");
    expect(next.usedIds.has("call20_0")).toBe(true);
    expect(next.usedIds.has("call5_0")).toBe(false);
  } finally {
    db.close();
  }
});
