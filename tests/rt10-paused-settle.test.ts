import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { runStatus, startTurn, type SessionDeps } from "../src/daemon/sessions/turns.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const dirs: string[] = [];
const prevCfg = process.env.KOICHI_USER_CONFIG;
afterAll(() => {
  if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = prevCfg;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setup(base: string, fanoutOverride?: (fanout: Fanout) => void) {
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  const db = openLog(":memory:");
  const sessions = new SessionStore(db);
  const fanout = new Fanout({ db, sessions });
  fanoutOverride?.(fanout);
  const provider = createStubProvider(() =>
    stubTurn({ text: "asking", calls: [{ id: "q1", name: "ask_user", args: { question: "Pick?", options: ["A", "B"], why: "testing" } }] }),
  );
  const deps: SessionDeps = { db, sessions, fanout, stateDir, catalog: defaultCatalog(), providerFactory: () => provider };
  const rec = sessions.create({ projectRoot: root, mode: "build" });
  return { db, sessions, fanout, deps, rec };
}

const endedEvents = (db: ReturnType<typeof openLog>, sessionId: string) =>
  readRun(db, sessionId)
    .filter((e) => e.kind === "session.turn_ended")
    .map((e) => JSON.parse(e.payload) as { runId: string; status: string });

describe("rt10 paused settle survives a logTurnEnded failure", () => {
  test("a throwing turn_ended log keeps the turn waiting with its pending ask and reports the error", async () => {
    const base = mkdtempSync(join(tmpdir(), "rt10-paused-settle-"));
    dirs.push(base);
    let thrown = false;
    const { db, fanout, deps, rec } = setup(base, (f) => {
      const original = f.subscriberCount.bind(f);
      f.subscriberCount = (sid: string) => {
        if (!thrown) {
          thrown = true;
          throw new Error("transient fanout failure");
        }
        return original(sid);
      };
    });
    const errors: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };
    try {
      const runId = startTurn(deps, rec.sessionId, "Ask me something");
      expect(runId).not.toBeNull();
      await rec.turn!.settled;
      expect(runStatus(db, runId!)).toBe("paused");
      expect(rec.turn).not.toBeNull();
      expect(rec.turn!.runId).toBe(runId!);
      expect(rec.turn!.phase).toBe("waiting");
      expect(rec.turn!.pendingAsk?.kind).toBe("ask_user");
      expect(rec.turn!.pendingAsk?.tool).toBe("ask_user");
      expect(endedEvents(db, rec.sessionId)).toEqual([{ runId: runId!, status: "paused" }]);
      expect(errors.some((line) => line.includes(rec.sessionId) && line.includes("transient fanout failure"))).toBe(true);
      const events = readRun(db, rec.sessionId);
      expect(fanout.subscriberCount(rec.sessionId)).toBeGreaterThanOrEqual(0);
      expect(events.some((e) => e.kind === "session.turn_ended" && JSON.parse(e.payload).status === "error")).toBe(false);
    } finally {
      console.error = origError;
      db.close();
    }
  });

  test("a normal paused settle still logs turn_ended once without reporting an error", async () => {
    const base = mkdtempSync(join(tmpdir(), "rt10-paused-settle-"));
    dirs.push(base);
    const { db, deps, rec } = setup(base);
    const errors: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };
    try {
      const runId = startTurn(deps, rec.sessionId, "Ask me something");
      await rec.turn!.settled;
      expect(rec.turn?.phase).toBe("waiting");
      expect(rec.turn?.pendingAsk?.kind).toBe("ask_user");
      expect(endedEvents(db, rec.sessionId)).toEqual([{ runId: runId!, status: "paused" }]);
      expect(errors).toEqual([]);
    } finally {
      console.error = origError;
      db.close();
    }
  });
});
