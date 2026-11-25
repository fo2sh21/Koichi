import { describe, expect, test } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { backfillAllProjections, replayRunProjections } from "../src/core/projections.ts";
import { appendTranscript, type TranscriptEntry } from "../src/core/transcript.ts";
import { searchSessions } from "../src/core/session-search.ts";
import type { SqlDb } from "../src/core/sqlite.ts";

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

function dumpSearch(db: SqlDb): string {
  return JSON.stringify(db.query("SELECT session_id, event_id, run_id, seq, idx, text FROM proj_search ORDER BY event_id, seq, idx").all());
}

describe("session search follows rewind", () => {
  test("cut rows leave the index, kept and post-rewind rows stay, replay matches", () => {
    const db = openLog(":memory:");
    const sessionId = "s-rewind-search";
    makeSession(db, sessionId);
    startTurn(db, sessionId, 1, "t1");
    appendTranscript(db, "t1", [userText("kept-alpha-marker-xyz")]);
    startTurn(db, sessionId, 2, "t2");
    appendTranscript(db, "t2", [userText("cut-beta-marker-xyz")]);
    appendEvent(
      db,
      sessionId,
      "session.rewound",
      { checkpointId: 1, runId: "t1", cutSeq: 999, restoredPaths: [] },
      { actor: "kernel" },
    );
    expect(searchSessions(db, "cut-beta-marker-xyz", 10)).toHaveLength(0);
    expect(searchSessions(db, "kept-alpha-marker-xyz", 10).length).toBeGreaterThan(0);
    startTurn(db, sessionId, 3, "t3");
    appendTranscript(db, "t3", [userText("post-gamma-marker-xyz")]);
    expect(searchSessions(db, "post-gamma-marker-xyz", 10).length).toBeGreaterThan(0);
    expect(searchSessions(db, "cut-beta-marker-xyz", 10)).toHaveLength(0);
    const before = dumpSearch(db);
    for (const runId of [sessionId, "t1", "t2", "t3"]) replayRunProjections(db, runId);
    expect(dumpSearch(db)).toBe(before);
    backfillAllProjections(db);
    expect(dumpSearch(db)).toBe(before);
  });
});
