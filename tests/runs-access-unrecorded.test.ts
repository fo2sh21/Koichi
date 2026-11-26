import { expect, test } from "bun:test";
import { openLog, startRun } from "../src/core/event-log.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { assertProjectAccess } from "../src/daemon/project-access.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";

test("a restricted client cannot cancel a run with no recorded project", () => {
  const db = openLog(":memory:");
  startRun(db, "run-unrecorded");
  const ctx = { connectionId: "k", channel: "pipe", client: { clientId: "c", name: "n", kind: "human", scopes: ["operate"], projects: [process.cwd()] } } as unknown as ConnectionContext;
  const deps = { db } as unknown as SessionDeps;
  let code: unknown;
  try {
    assertProjectAccess("runs.cancel", { runId: "run-unrecorded" }, ctx, deps);
  } catch (e) {
    code = (e as { code?: unknown }).code;
  }
  expect(code).toBe(-32003);
  db.close();
});
