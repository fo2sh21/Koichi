import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openLog, readRun } from "../core/event-log.ts";
import { allowProposal } from "../executor/stub.ts";
import { runGraph } from "../graph/executor.ts";
import { buildDirectGraph } from "../graph/nodes.ts";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const db = openLog(":memory:");
await runGraph(db, "slice-allow", buildDirectGraph({ id: "slice-allow", ...allowProposal }), { mode: "build", projectRoot });
await runGraph(db, "slice-deny", buildDirectGraph({ id: "slice-deny", tool: "read_file", args: { path: "../outside.txt" } }), { mode: "plan", projectRoot });
for (const runId of ["slice-allow", "slice-deny"]) {
  console.log(JSON.stringify({ runId, events: readRun(db, runId).map((e) => ({ seq: e.seq, kind: e.kind, actor: e.actor })) }, null, 2));
}
