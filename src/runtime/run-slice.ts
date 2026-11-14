import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openLog, readRun } from "../core/event-log.ts";
import { runSlice } from "../executor/executor.ts";
import { allowProposal, denyProposal } from "../executor/stub.ts";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const db = openLog(":memory:");
runSlice(db, "slice-allow", allowProposal, { mode: "build", projectRoot });
runSlice(db, "slice-deny", denyProposal, { mode: "plan", projectRoot });
for (const runId of ["slice-allow", "slice-deny"]) {
  console.log(JSON.stringify({ runId, events: readRun(db, runId).map((e) => ({ seq: e.seq, kind: e.kind, actor: e.actor })) }, null, 2));
}
