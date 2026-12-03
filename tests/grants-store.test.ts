import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { callerOf } from "../src/core/caller.ts";
import { rebuildRunProjections, verifyProjections } from "../src/core/projections.ts";
import type { SqlDb as Database } from "../src/core/sqlite.ts";
import { openDatabase } from "../src/core/sqlite.ts";
import {
  activeGrants,
  argHash,
  deniedHash,
  listGrants,
  recordDenial,
  recordGrant,
  revokeGrant,
} from "../src/gateway/grants.ts";

function mkdb(): Database {
  const db = openLog(":memory:");
  startRun(db, "r");
  return db;
}

function makeV3Db(path: string): void {
  const db = openDatabase(path, { create: true });
  db.exec(readFileSync(join(import.meta.dir, "fixtures", "schema-v3.sql"), "utf8"));
  db.exec("INSERT INTO schema_version (version) VALUES (1); INSERT INTO schema_version (version) VALUES (2); INSERT INTO schema_version (version) VALUES (3);");
  db.exec("INSERT INTO runs (id, status) VALUES ('r', 'paused')");
  db.exec("INSERT INTO budgets (run_id, max_steps, max_tokens, steps_used, tokens_used) VALUES ('r', 7, 900, 5, 120)");
  db.exec(
    `INSERT INTO events (run_id, seq, actor, kind, payload) VALUES ('r', 0, 'kernel', 'budget.reset', '{"baseSteps":5,"windowMaxSteps":4}')`,
  );
  db.close();
}

describe("grants store", () => {
  test("records and lists a grant of each scope in event order", () => {
    const db = mkdb();
    recordGrant(db, "r", { scope: "once", tool: "t", grantKey: "k1", argHash: "h1", taint: false, registryVersion: "v1" }, "user");
    recordGrant(db, "r", { scope: "run", tool: "t", grantKey: "k2", taint: true, registryVersion: "v1" }, "user");
    recordGrant(db, "r", { scope: "project", tool: "t", grantKey: "k3", taint: false, registryVersion: "v1" }, "user");
    const rows = listGrants(db, "r");
    expect(rows.map((g) => g.scope)).toEqual(["once", "run", "project"]);
    expect(rows.map((g) => g.eventId)).toEqual([1, 2, 3]);
    expect(rows[0]).toMatchObject({ kind: "grant", tool: "t", grantKey: "k1", argHash: "h1", taint: false, registryVersion: "v1", revoked: false, used: false });
    expect(rows[1]).toMatchObject({ kind: "grant", grantKey: "k2", argHash: null, taint: true });
    expect(rows[2]).toMatchObject({ kind: "grant", grantKey: "k3", argHash: null });
    db.close();
  });

  test("once scope requires argHash", () => {
    const db = mkdb();
    expect(() =>
      recordGrant(db, "r", { scope: "once", tool: "t", grantKey: "k", taint: false, registryVersion: "v1" }, "user"),
    ).toThrow();
    expect(listGrants(db, "r")).toEqual([]);
    db.close();
  });

  test("grant events require the user actor", () => {
    const db = mkdb();
    const payload = { scope: "run", tool: "t", grantKey: "k", taint: false, registryVersion: "v1" };
    expect(() => appendEvent(db, "r", "grant.recorded", payload, { actor: "kernel" })).toThrow();
    expect(() => appendEvent(db, "r", "grant.recorded", payload, { actor: "model" })).toThrow();
    expect(() => appendEvent(db, "r", "grant.denied", { tool: "t", grantKey: "k", argHash: "h", registryVersion: "v1" }, { actor: "kernel" })).toThrow();
    expect(() => appendEvent(db, "r", "grant.revoked", { grantEventId: 1 }, { actor: "model" })).toThrow();
    expect(() =>
      recordGrant(db, "r", { scope: "run", tool: "t", grantKey: "k", taint: false, registryVersion: "v1" }, "kernel"),
    ).toThrow();
    expect(listGrants(db, "r")).toEqual([]);
    db.close();
  });

  test("revoked grants are not active", () => {
    const db = mkdb();
    const e = recordGrant(db, "r", { scope: "run", tool: "t", grantKey: "k", taint: false, registryVersion: "v1" }, "user");
    expect(activeGrants(db, "r", "v1").map((g) => g.grantKey)).toEqual(["k"]);
    revokeGrant(db, "r", e.id, "user");
    expect(activeGrants(db, "r", "v1")).toEqual([]);
    expect(listGrants(db, "r").filter((g) => g.kind === "grant").map((g) => g.revoked)).toEqual([true]);
    db.close();
  });

  test("grants are scoped to the registry version that recorded them", () => {
    const db = mkdb();
    recordGrant(db, "r", { scope: "run", tool: "t", grantKey: "k", taint: false, registryVersion: "a" }, "user");
    expect(activeGrants(db, "r", "a")).toHaveLength(1);
    expect(activeGrants(db, "r", "b")).toEqual([]);
    db.close();
  });

  test("denials are recorded and deniedHash matches key and hash", () => {
    const db = mkdb();
    recordDenial(db, "r", { tool: "t", grantKey: "k", argHash: "h", registryVersion: "v1" }, "user");
    expect(listGrants(db, "r")).toHaveLength(1);
    expect(listGrants(db, "r")[0]).toMatchObject({ kind: "denial", scope: null, grantKey: "k", argHash: "h" });
    expect(deniedHash(db, "r", "k", "h")).toBe(true);
    expect(deniedHash(db, "r", "k", "other")).toBe(false);
    expect(deniedHash(db, "r", "other", "h")).toBe(false);
    expect(activeGrants(db, "r", "v1")).toEqual([]);
    db.close();
  });

  test("argHash is stable across key order and differs per tool", () => {
    expect(argHash("t", { a: 1, b: 2 })).toBe(argHash("t", { b: 2, a: 1 }));
    expect(argHash("t", { a: 1 })).not.toBe(argHash("t", { a: 2 }));
    expect(argHash("t1", { a: 1 })).not.toBe(argHash("t2", { a: 1 }));
    expect(argHash("t", { a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });

  test("malformed grant payloads are ignored by the projection", () => {
    const db = mkdb();
    const bad: [string, unknown][] = [
      ["grant.recorded", { scope: "forever", tool: "t", grantKey: "k", taint: false, registryVersion: "v1" }],
      ["grant.recorded", { scope: "once", tool: "t", grantKey: "k", taint: false, registryVersion: "v1" }],
      ["grant.recorded", { scope: "run", tool: 7, grantKey: "k", taint: false, registryVersion: "v1" }],
      ["grant.recorded", { scope: "run", tool: "t", grantKey: "k", taint: "yes", registryVersion: "v1" }],
      ["grant.denied", { tool: "t", grantKey: "k", registryVersion: "v1" }],
      ["grant.revoked", { grantEventId: "1" }],
      ["grant.revoked", { grantEventId: 9999 }],
    ];
    for (const [kind, payload] of bad) {
      appendEvent(db, "r", kind, payload, { actor: "user" });
    }
    expect(listGrants(db, "r")).toEqual([]);
    expect(verifyProjections(db, "r").ok).toBe(true);
    db.close();
  });

  test("projection ignores grant events from non-user actors", () => {
    const db = mkdb();
    db.exec(
      `INSERT INTO events (run_id, seq, actor, kind, payload) VALUES ('r', 0, 'kernel', 'grant.recorded', '{"scope":"run","tool":"t","grantKey":"k","taint":false,"registryVersion":"v1"}')`,
    );
    rebuildRunProjections(db, "r");
    expect(listGrants(db, "r")).toEqual([]);
    db.close();
  });

  test("verify and rebuild reproduce the grant store", () => {
    const db = mkdb();
    const e = recordGrant(db, "r", { scope: "once", tool: "t", grantKey: "k1", argHash: "h1", taint: false, registryVersion: "v1" }, "user");
    recordGrant(db, "r", { scope: "run", tool: "t", grantKey: "k2", taint: false, registryVersion: "v1" }, "user");
    recordDenial(db, "r", { tool: "t", grantKey: "k3", argHash: "h3", registryVersion: "v1" }, "user");
    revokeGrant(db, "r", e.id, "user");
    expect(verifyProjections(db, "r").ok).toBe(true);
    const before = listGrants(db, "r");
    expect(before).toHaveLength(3);
    rebuildRunProjections(db, "r");
    expect(listGrants(db, "r")).toEqual(before);
    expect(verifyProjections(db, "r").ok).toBe(true);
    db.close();
  });

  test("callerOf defaults to model and reads script callers", () => {
    expect(callerOf(null)).toEqual({ kind: "model" });
    expect(callerOf({})).toEqual({ kind: "model" });
    expect(callerOf({ caller: 42 })).toEqual({ kind: "model" });
    expect(callerOf({ caller: { kind: "script" } })).toEqual({ kind: "model" });
    expect(callerOf({ caller: { kind: "script", callId: "" } })).toEqual({ kind: "model" });
    expect(callerOf({ caller: { kind: "model" } })).toEqual({ kind: "model" });
    expect(callerOf({ caller: { kind: "script", callId: "c1" } })).toEqual({ kind: "script", callId: "c1" });
  });
});

describe("grants store migration v3 to v4", () => {
  test("a v3 database migrates to v4 with proj_grants and keeps its rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-grants-"));
    const path = join(dir, "runs.db");
    makeV3Db(path);
    const db = openLog(path);
    expect(
      (db.query("SELECT version FROM schema_version ORDER BY version").all() as { version: number }[]).map((r) => r.version),
    ).toEqual([1, 2, 3, 4, 5, 6]);
    expect(db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'proj_grants'").get()).not.toBeNull();
    const migrated = db.query("PRAGMA table_info(proj_grants)").all();
    const fresh = openLog(":memory:");
    expect(fresh.query("PRAGMA table_info(proj_grants)").all()).toEqual(migrated);
    fresh.close();
    expect((db.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(1);
    expect(verifyProjections(db, "r").ok).toBe(true);
    db.close();
  });
});
