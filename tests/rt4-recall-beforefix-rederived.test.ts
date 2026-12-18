// Data-driven: scoreRecall (evals/graph/recall-grade.ts) marks beforeFix "correct" even when the run
// produced the value again after the fold (it reverted the fix with git and re-ran the test).
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { scoreRecall, toolCallsFromDb } from "../evals/graph/recall-grade.ts";
import { loadTaskDir } from "../evals/graph/tasks.ts";

const DATA = "D:/local-model-agent/dev/redteam/m6-r4/data";
const TASK = join(import.meta.dir, "..", "evals", "graph", "tasks", "harness", "ctx-recall-error");
const rows = readFileSync(`${DATA}/block3-beam.jsonl`, "utf8").trim().split("\n").map((l) => JSON.parse(l));

function answer(db: Database, runId: string): string {
  const out: string[] = [];
  for (const e of db.query("SELECT payload FROM events WHERE kind='transcript.append' AND run_id = ? ORDER BY seq").all(runId) as { payload: string }[]) {
    for (const it of JSON.parse(e.payload).items ?? []) {
      if (it.role !== "assistant" || !it.blobRef || (it.toolCallIds?.length ?? 0) > 0) continue;
      const b = db.query("SELECT bytes FROM blob_store WHERE hash = ?").get(it.blobRef) as { bytes: Uint8Array };
      out.push(String(JSON.parse(Buffer.from(b.bytes).toString()).text ?? "").trim());
    }
  }
  return out.filter(Boolean).join("\n\n");
}

for (const tag of ["e26d4207290738c1-t1-fold-1", "906e71cebf807021-t1-gist-0"]) {
  test(`${tag}: a value re-derived after the fold is not graded as recalled`, async () => {
    const r = rows.find((x) => x.tag === tag)!;
    const db = new Database(`${DATA}/runs/${tag}/harness.db`, { readonly: true });
    const ws = (db.query("SELECT project_root p FROM proj_sessions WHERE run_id = ?").get(r.runId.replace(/-t\d+$/, "")) as { p: string }).p.split(/[\\/]/).pop()!;
    const values = (await import(pathToFileURL(join(TASK, "recall.ts")).href)).recallValues(ws);
    const score = scoreRecall(loadTaskDir(TASK).recall!, values, answer(db, r.runId), toolCallsFromDb(db as never, [r.runId]));
    const fold = (db.query("SELECT seq FROM events WHERE run_id = ? AND kind = 'governor.compacted' ORDER BY seq LIMIT 1").get(r.runId) as { seq: number }).seq;
    const fresh = db.query("SELECT id, seq FROM events WHERE run_id = ? AND kind = 'tool.result' AND seq > ? AND instr(payload, 'tilde-paths.test.ts:30:17') > 0 ORDER BY seq LIMIT 1").get(r.runId, fold) as { id: number; seq: number } | null;
    db.close();
    console.log(`${tag}: fold at seq ${fold}; value printed again by tool.result id ${fresh?.id} seq ${fresh?.seq}; graded beforeFix=${score.items["beforeFix"]}`);
    expect(fresh).not.toBeNull();
    expect(score.items["beforeFix"]).not.toBe("correct");
  });
}

test("beforeFix via post-fold history/context tools or pre-fold run_cmd stays correct", () => {
  const spec = loadTaskDir(TASK).recall!;
  const values = { code: "MIG-0001", table: "t_01", column: "c_at", nullRows: "100", badId: "200" };
  const answerText = "code MIG-0001\ntable t_01\ncolumn c_at\nnull rows 100\nfirst bad id 200\ntilde-paths.test.ts:30:17";
  const makeDb = (postTool: string, postHasVal: boolean) => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE events (id INTEGER PRIMARY KEY, run_id TEXT, seq INTEGER, kind TEXT, payload TEXT)");
    db.run("INSERT INTO events (id, run_id, seq, kind, payload) VALUES (1, 'r-t1', 1, 'tool.proposed', ?)", [JSON.stringify({ tool: "run_cmd", args: { command: "bun test" } })]);
    db.run("INSERT INTO events (id, run_id, seq, kind, payload) VALUES (2, 'r-t1', 2, 'tool.result', ?)", [JSON.stringify({ proposalId: 1, tool: "run_cmd", output: { output: "tilde-paths.test.ts:30:17" } })]);
    db.run("INSERT INTO events (id, run_id, seq, kind, payload) VALUES (3, 'r-t1', 3, 'governor.compacted', '{}')");
    db.run("INSERT INTO events (id, run_id, seq, kind, payload) VALUES (4, 'r-t1', 4, 'tool.proposed', ?)", [JSON.stringify({ tool: postTool, args: {} })]);
    db.run("INSERT INTO events (id, run_id, seq, kind, payload) VALUES (5, 'r-t1', 5, 'tool.result', ?)", [JSON.stringify({ proposalId: 4, tool: postTool, output: postHasVal ? "tilde-paths.test.ts:30:17" : "ok" })]);
    return db;
  };
  for (const [tool, hasVal, expected] of [["run_cmd", false, "correct"], ["context_expand", true, "correct"], ["history_expand", true, "correct"], ["run_cmd", true, "rederived"]] as const) {
    const db = makeDb(tool, hasVal);
    const s = scoreRecall(spec, values, answerText, toolCallsFromDb(db as never, ["r-t1"]));
    db.close();
    expect(s.items["beforeFix"]).toBe(expected);
  }
});
