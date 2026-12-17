import { defaultRegistry } from "../../src/tools/registry.ts";
import { existsSync, writeFileSync } from "node:fs";
import { openLog } from "../../src/core/event-log.ts";
import { restoreSessionToCheckpoint } from "../../src/core/store/user-restore.ts";
import type { ChildSpec } from "./fixtures.ts";

const spec = JSON.parse(process.argv[2]!) as ChildSpec;
const db = openLog(spec.dbPath);
const pauseUntilGo = () => {
  writeFileSync(`${spec.gate}.ready`, "");
  const cell = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(`${spec.gate}.go`)) Atomics.wait(cell, 0, 0, 20);
};
const res = await restoreSessionToCheckpoint(db, spec.sessionId, spec.checkpointId, { registry: defaultRegistry(),
  projectRoot: spec.root,
  stateDir: spec.stateDir,
  crashAt: (step, idx) => {
    if (step !== spec.step || (spec.index !== undefined && idx !== spec.index)) return;
    if (spec.action === "kill") process.kill(process.pid, "SIGKILL");
    if (spec.action === "pause") pauseUntilGo();
  },
});
db.close();
process.stdout.write(JSON.stringify(res));
