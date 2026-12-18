import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { scoreRecall, toolCallsFromDb } from "../evals/graph/recall-grade.ts";
import { loadTaskDir } from "../evals/graph/tasks.ts";

const TASK = join(import.meta.dir, "..", "evals", "graph", "tasks", "harness", "ctx-recall-error");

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
