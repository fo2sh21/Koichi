import { afterAll, expect, test } from "bun:test";
import { openLog } from "../src/core/event-log.ts";
import { expireCheckpoints } from "../src/core/store/retention.ts";
import { runStoreGc } from "../src/core/store/gc.ts";
import { checkpointDiff } from "../src/daemon/sessions/checkpoint-methods.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { cleanup, scratch, seedSession, write } from "./torture/fixtures.ts";

afterAll(cleanup);

test("checkpoints.diff refuses an expired checkpoint after GC swept its tree", () => {
  const s = scratch("rt4-expired-diff");
  const { sessionId, target } = seedSession(
    s,
    (r) => write(r, "a.txt", "v0"),
    (r) => write(r, "a.txt", "v1"),
  );
  const db = openLog(s.dbPath);
  try {
    db.query("UPDATE checkpoints SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(target);
    expect(expireCheckpoints(db, Date.now())).toBe(1);
    runStoreGc(db, s.stateDir, { graceMs: 0 });
    const deps = { db, sessions: new SessionStore(db), fanout: { publish() {} }, stateDir: s.stateDir } as never;
    let err: unknown;
    try {
      checkpointDiff(deps, { sessionId, checkpointId: String(target) });
    } catch (e) {
      err = e;
    }
    expect((err as { code?: number }).code).toBe(ERROR_CODES.invalid_state);
    expect(String((err as Error).message)).toContain("expired");
  } finally {
    db.close();
  }
});
