import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { startTurn, type SessionDeps } from "../src/daemon/sessions/turns.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const dirs: string[] = [];
const prevCfg = process.env.KOICHI_USER_CONFIG;
afterAll(() => {
  if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = prevCfg;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setup(base: string) {
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  const db = openLog(":memory:");
  const sessions = new SessionStore(db);
  const fanout = new Fanout({ db, sessions });
  const deps: SessionDeps = {
    db,
    sessions,
    fanout,
    stateDir,
    catalog: defaultCatalog(),
    providerFactory: () => createStubProvider(() => stubTurn({ text: "ok" })),
  };
  const rec = sessions.create({ projectRoot: root, mode: "build" });
  return { db, deps, rec };
}

function breakEnvelopeQuery(db: ReturnType<typeof openLog>): void {
  const origQuery = db.query.bind(db);
  (db as { query: typeof db.query }).query = ((sql: string) => {
    if (sql.includes("plan.amendment_approved")) throw new Error("transient envelope query failure");
    return origQuery(sql);
  }) as typeof db.query;
}

describe("rt10 runaway turn setup failures end the turn", () => {
  test("a carriedEnvelope query failure while starting a turn clears session.turn and logs an error", async () => {
    const base = mkdtempSync(join(tmpdir(), "rt10-turn-setup-"));
    dirs.push(base);
    const { db, deps, rec } = setup(base);
    try {
      rec.envelopeRun = "env-run";
      breakEnvelopeQuery(db);
      const runId = startTurn(deps, rec.sessionId, "Do work");
      expect(runId).not.toBeNull();
      const settled = rec.turn!.settled;
      await settled;
      expect(rec.turn).toBeNull();
      const ended = readRun(db, rec.sessionId)
        .filter((e) => e.kind === "session.turn_ended")
        .map((e) => JSON.parse(e.payload) as { runId: string; status: string });
      expect(ended).toEqual([{ runId: runId!, status: "error" }]);
    } finally {
      db.close();
    }
  });

  test("a normal turn without an envelope still runs and clears the turn", async () => {
    const base = mkdtempSync(join(tmpdir(), "rt10-turn-setup-"));
    dirs.push(base);
    const { db, deps, rec } = setup(base);
    try {
      startTurn(deps, rec.sessionId, "Do work");
      await rec.turn!.settled;
      expect(rec.turn).toBeNull();
      const statuses = readRun(db, rec.sessionId)
        .filter((e) => e.kind === "session.turn_ended")
        .map((e) => JSON.parse(e.payload).status as string);
      expect(statuses).toEqual(["succeeded"]);
    } finally {
      db.close();
    }
  });
});
