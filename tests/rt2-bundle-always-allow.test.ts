import { afterAll, expect, test } from "bun:test";
import { appendEvent, openLog } from "../src/core/event-log.ts";
import { projectedAlwaysAllow, verifyProjections } from "../src/core/projections.ts";
import { buildSessionBundle } from "../src/runtime/bundle/export.ts";
import { importSessionBundle } from "../src/runtime/bundle/import.ts";
import { cleanup, scratch, seedSession, write } from "./torture/fixtures.ts";

afterAll(cleanup);

test("#182: an imported session never brings always-allow with it", () => {
  const s = scratch("rt2-182");
  const { sessionId } = seedSession(
    s,
    (r) => write(r, "a.txt", "v0"),
    (r) => write(r, "a.txt", "v1"),
  );
  const src = openLog(s.dbPath);
  const runs = (src.query("SELECT id FROM runs").all() as { id: string }[]).map((r) => r.id);
  for (const r of runs) appendEvent(src, r, "policy.always_allow_changed", { enabled: true }, { actor: "user" });
  expect(runs.every((r) => projectedAlwaysAllow(src, r))).toBe(true);
  const { zip } = buildSessionBundle(src, s.stateDir, sessionId);
  src.close();

  const t = scratch("rt2-182-dst");
  const db = openLog(t.dbPath);
  try {
    importSessionBundle(db, t.stateDir, zip);
    const imported = (db.query("SELECT id FROM runs").all() as { id: string }[]).map((r) => r.id);
    expect(imported.length).toBe(runs.length);
    expect(imported.filter((r) => projectedAlwaysAllow(db, r))).toEqual([]);
    for (const r of imported) expect(verifyProjections(db, r).ok).toBe(true);
  } finally {
    db.close();
  }
});
