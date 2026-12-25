import { expect, test } from "bun:test";
import { recalledTaint } from "../src/context/recall/taint.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { historyFindTool } from "../src/tools/history.ts";

type Found = { matches: string[]; outputs?: string[] };

function logged(calls: { tool: string; args: object; result: object }[]) {
  const db = openLog(":memory:");
  startRun(db, "r");
  const seqs = calls.map((c) => {
    const { id } = appendEvent(db, "r", "tool.proposed", { tool: c.tool, args: c.args }, { actor: "model" });
    return appendEvent(db, "r", "tool.result", { tool: c.tool, proposalId: id, ...c.result }, { actor: "kernel" }).seq;
  });
  return { db, seqs };
}

const calls = [
  { tool: "read_file", args: { path: "src/a.ts" }, result: { ok: true, output: { path: "src/a.ts", content: "const needle = 1;" } } },
  { tool: "edit_file", args: { path: "src/a.ts" }, result: { ok: false, error: "needle not found in the file" } },
  { tool: "read_file", args: { path: "src/b.ts" }, result: { ok: true, output: { path: "src/b.ts", content: "needle in b" } } },
  { tool: "run_cmd", args: { command: "cat x" }, result: { ok: true, output: { exitCode: 0, output: "needle in a command" } } },
];

test("history_find with a path searches only that file's outputs, failed calls included", () => {
  const { db, seqs } = logged(calls);
  const ctx = { projectRoot: ".", runId: "r", log: db };
  const find = (args: object) => (historyFindTool.run(args, ctx) as Found).outputs!.map((o) => Number(/^#(\d+)/.exec(o)![1]));
  expect(find({ path: "src\\A.ts", text: "needle" })).toEqual([seqs[0]!, seqs[1]!]);
  expect(find({ path: "src/a.ts", text: "needle", limit: 1 })).toEqual([seqs[1]!]);
  expect(find({ path: "src/a.ts", text: "needle", kind: "read" })).toEqual([seqs[0]!]);
  expect(find({ path: "src/none.ts", text: "needle" })).toEqual([]);
  expect(find({ text: "needle" })).toEqual(seqs);
  db.close();
});

test("the taint check covers the same outputs as the path search", () => {
  const { db } = logged(calls);
  const taint = (args: object, tainted: string) => recalledTaint(db, "r", "history_find", { text: "needle", ...args }, (tool) => tool === tainted);
  expect(taint({}, "run_cmd")).toBe("run_cmd");
  expect(taint({ path: "src/a.ts" }, "run_cmd")).toBeNull();
  expect(taint({ path: "src/a.ts" }, "edit_file")).toBe("edit_file");
  db.close();
});
