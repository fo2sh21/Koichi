import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendHandover } from "../src/core/handover.ts";
import { searchFtsAvailable } from "../src/core/session-search-index.ts";
import { searchSessions } from "../src/core/session-search.ts";
import { appendTranscript, type TranscriptEntry } from "../src/core/transcript.ts";
import type { SqlDb } from "../src/core/sqlite.ts";

function openDb(): { db: SqlDb; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "lma-search-node-"));
  return { db: openLog(join(dir, "log.db")), dir };
}

function userText(text: string): TranscriptEntry {
  return { source: "user", item: { kind: "user_text", text } };
}

function makeSession(db: SqlDb, sessionId: string): void {
  startRun(db, sessionId);
  appendEvent(db, sessionId, "session.created", { projectRoot: "/", mode: "build" }, { actor: "kernel" });
}

function startTurn(db: SqlDb, sessionId: string, turn: number, runId: string): void {
  startRun(db, runId);
  appendEvent(db, sessionId, "session.turn_started", { runId, turn }, { actor: "kernel" });
}

test("session search works under node:sqlite", () => {
  const { db, dir } = openDb();
  try {
    assert.equal(searchFtsAvailable(db), true);
    makeSession(db, "s-1");
    startTurn(db, "s-1", 1, "s-1-t1");
    const t1 = [userText("node repeatme alpha"), userText("node wobblewombat beta")];
    appendTranscript(db, "s-1-t1", t1);
    startTurn(db, "s-1", 2, "s-1-t2");
    appendHandover(
      db,
      "s-1-t2",
      "s-1-t1",
      { items: t1, readSet: {}, modelWritten: [], activeToolsets: [], compactionSessionId: null, fromPin: null },
      { snapshotHash: "node", registryVersion: null },
    );
    appendTranscript(db, "s-1-t2", [userText("node repeatme alpha again")]);
    const repeats = searchSessions(db, "repeatme");
    assert.equal(repeats.length, 2);
    const single = searchSessions(db, "wobblewombat");
    assert.equal(single.length, 1);
    assert.equal(single[0].sessionId, "s-1");
    assert.equal(typeof single[0].cursor, "number");
    assert.ok(single[0].snippet.includes("wobblewombat"));
    assert.throws(() => searchSessions(db, "   "));
    db.exec("DROP TABLE fts_session_text");
    assert.equal(searchFtsAvailable(db), false);
    const fallback = searchSessions(db, "wobblewombat");
    assert.equal(fallback.length, 1);
    assert.ok(fallback[0].snippet.includes("wobblewombat"));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
