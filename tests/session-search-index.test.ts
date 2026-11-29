import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendHandover } from "../src/core/handover.ts";
import { backfillAllProjections, replayRunProjections, verifyProjections } from "../src/core/projections.ts";
import { searchFtsAvailable } from "../src/core/session-search-index.ts";
import { searchSessions } from "../src/core/session-search.ts";
import { appendTranscript, rewriteTranscript, type TranscriptEntry } from "../src/core/transcript.ts";
import type { SqlDb } from "../src/core/sqlite.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function openDb(): SqlDb {
  const dir = mkdtempSync(join(tmpdir(), "lma-search-idx-"));
  dirs.push(dir);
  return openLog(join(dir, "log.db"));
}

function userText(text: string): TranscriptEntry {
  return { source: "user", item: { kind: "user_text", text } };
}

function assistantText(text: string, reasoning = ""): TranscriptEntry {
  return {
    source: "model",
    item: {
      kind: "assistant",
      text,
      reasoning: reasoning === "" ? [] : [{ field: "reasoning_content", text: reasoning }],
      toolCalls: [],
    },
  };
}

function toolResult(text: string): TranscriptEntry {
  return { source: "tool", item: { kind: "tool_result", toolCallId: "c1", ok: true, content: text } };
}

function makeSession(db: SqlDb, sessionId: string): void {
  startRun(db, sessionId);
  appendEvent(db, sessionId, "session.created", { projectRoot: "/", mode: "build" }, { actor: "kernel" });
}

function startTurn(db: SqlDb, sessionId: string, turn: number, runId: string): void {
  startRun(db, runId);
  appendEvent(db, sessionId, "session.turn_started", { runId, turn }, { actor: "kernel" });
}

function hand(db: SqlDb, runId: string, fromRunId: string, items: TranscriptEntry[]): void {
  appendHandover(
    db,
    runId,
    fromRunId,
    {
      items,
      readSet: {},
      modelWritten: [],
      activeToolsets: [],
      compactionSessionId: null,
      fromPin: null,
    },
    { snapshotHash: "deadbeef", registryVersion: null },
  );
}

function searchRowCount(db: SqlDb): number {
  return (db.query("SELECT COUNT(*) AS n FROM proj_search").get() as { n: number }).n;
}

describe("projection-maintained session search", () => {
  test("fts backs the index when available", () => {
    const db = openDb();
    try {
      expect(searchFtsAvailable(db)).toBe(true);
    } finally {
      db.close();
    }
  });

  test("same text in two sessions gives one hit per session", () => {
    const db = openDb();
    try {
      makeSession(db, "s-a");
      startTurn(db, "s-a", 1, "s-a-t1");
      appendTranscript(db, "s-a-t1", [userText("pineapple query here")]);
      makeSession(db, "s-b");
      startTurn(db, "s-b", 1, "s-b-t1");
      appendTranscript(db, "s-b-t1", [userText("pineapple query here")]);
      const hits = searchSessions(db, "pineapple");
      expect(hits.length).toBe(2);
      expect(new Set(hits.map((h) => h.sessionId))).toEqual(new Set(["s-a", "s-b"]));
    } finally {
      db.close();
    }
  });

  test("repeated words across three turns give two hits while carried rows stay out", () => {
    const db = openDb();
    try {
      makeSession(db, "s-1");
      startTurn(db, "s-1", 1, "s-1-t1");
      const t1 = [userText("repeatme alpha"), assistantText("zebra stripes answer")];
      appendTranscript(db, "s-1-t1", t1);
      startTurn(db, "s-1", 2, "s-1-t2");
      hand(db, "s-1-t2", "s-1-t1", t1);
      appendTranscript(db, "s-1-t2", [userText("second question")]);
      startTurn(db, "s-1", 3, "s-1-t3");
      hand(db, "s-1-t3", "s-1-t2", [...t1, userText("second question")]);
      appendTranscript(db, "s-1-t3", [userText("repeatme alpha")]);
      expect(searchRowCount(db)).toBe(4);
      const repeats = searchSessions(db, "repeatme");
      expect(repeats.length).toBe(2);
      const zebras = searchSessions(db, "zebra");
      expect(zebras.length).toBe(1);
    } finally {
      db.close();
    }
  });

  test("deleted sessions are excluded and archived sessions are included", () => {
    const db = openDb();
    try {
      makeSession(db, "s-del");
      startTurn(db, "s-del", 1, "s-del-t1");
      appendTranscript(db, "s-del-t1", [userText("deleteme marker")]);
      makeSession(db, "s-arch");
      startTurn(db, "s-arch", 1, "s-arch-t1");
      appendTranscript(db, "s-arch-t1", [userText("archiveme marker")]);
      appendEvent(db, "s-del", "session.deleted", {}, { actor: "kernel" });
      appendEvent(db, "s-arch", "session.archived", {}, { actor: "kernel" });
      expect(searchSessions(db, "deleteme")).toEqual([]);
      const hits = searchSessions(db, "archiveme");
      expect(hits.length).toBe(1);
      expect(hits[0].sessionId).toBe("s-arch");
    } finally {
      db.close();
    }
  });

  test("reasoning, attachments and harness notes stay out of the index", () => {
    const db = openDb();
    try {
      makeSession(db, "s-1");
      startTurn(db, "s-1", 1, "s-1-t1");
      appendTranscript(db, "s-1-t1", [
        assistantText("visible answer", "invisible chain of thought"),
        { source: "user", item: { kind: "attachment", name: "pic.png", media: "image", mime: "image/png", bytes: 3, blobRef: "00".repeat(32) } },
        { source: "harness", item: { kind: "note", text: "invisible harness scribble" } },
        { source: "harness", item: { kind: "prior_context", text: "invisible prior context" } },
        { source: "harness", item: { kind: "summary", text: "invisible summary" } },
      ]);
      expect(searchRowCount(db)).toBe(1);
      expect(searchSessions(db, "invisible")).toEqual([]);
      expect(searchSessions(db, "visible").length).toBe(1);
    } finally {
      db.close();
    }
  });

  test("tool result text is indexed", () => {
    const db = openDb();
    try {
      makeSession(db, "s-1");
      startTurn(db, "s-1", 1, "s-1-t1");
      appendTranscript(db, "s-1-t1", [toolResult("tool says wobblewombat")]);
      const hits = searchSessions(db, "wobblewombat");
      expect(hits.length).toBe(1);
    } finally {
      db.close();
    }
  });

  test("superseded rows leave the index on rewrite", () => {
    const db = openDb();
    try {
      makeSession(db, "s-1");
      startTurn(db, "s-1", 1, "s-1-t1");
      const stored = appendTranscript(db, "s-1-t1", [userText("vanishing trumpet")]);
      expect(searchSessions(db, "vanishing").length).toBe(1);
      rewriteTranscript(db, "s-1-t1", {
        kind: "supersede",
        reason: "test",
        supersedes: [{ seq: stored.event.seq, idx: 0 }],
        entries: [userText("replacement flute")],
      });
      expect(searchSessions(db, "vanishing")).toEqual([]);
      expect(searchSessions(db, "flute").length).toBe(1);
    } finally {
      db.close();
    }
  });

  test("snippets strip escapes, clip, and malformed fts input works", () => {
    const db = openDb();
    try {
      makeSession(db, "s-1");
      startTurn(db, "s-1", 1, "s-1-t1");
      appendTranscript(db, "s-1-t1", [userText(`\u001b[31mredword\u001b[0m says hello \u0001 ${"x".repeat(9000)}`)]);
      const hits = searchSessions(db, 'redword "hello');
      expect(hits.length).toBe(1);
      expect(hits[0].snippet).toContain("redword");
      expect(hits[0].snippet.includes("\u001b")).toBe(false);
      expect(hits[0].snippet.includes("\u0001")).toBe(false);
      expect(hits[0].snippet.length).toBeLessThanOrEqual(4096);
      expect(searchSessions(db, "foo-bar \"x").length).toBe(0);
    } finally {
      db.close();
    }
  });

  test("like fallback searches the plain table when fts is gone", () => {
    const db = openDb();
    try {
      makeSession(db, "s-1");
      startTurn(db, "s-1", 1, "s-1-t1");
      appendTranscript(db, "s-1-t1", [userText("fallback turnip")]);
      db.exec("DROP TABLE fts_session_text");
      expect(searchFtsAvailable(db)).toBe(false);
      const hits = searchSessions(db, "turnip");
      expect(hits.length).toBe(1);
      expect(hits[0].snippet).toContain("turnip");
    } finally {
      db.close();
    }
  });

  test("replaying projections from the log gives identical rows and hits", () => {
    const db = openDb();
    try {
      makeSession(db, "s-1");
      startTurn(db, "s-1", 1, "s-1-t1");
      const t1 = [userText("replayme alpha"), assistantText("replayme beta")];
      appendTranscript(db, "s-1-t1", t1);
      startTurn(db, "s-1", 2, "s-1-t2");
      hand(db, "s-1-t2", "s-1-t1", t1);
      appendTranscript(db, "s-1-t2", [userText("replayme gamma")]);
      const before = db
        .query("SELECT session_id, event_id, run_id, seq, idx, text FROM proj_search ORDER BY run_id, seq, idx")
        .all();
      const hitsBefore = searchSessions(db, "replayme");
      const runs = (db.query("SELECT id FROM runs WHERE id != 's-1'").all() as { id: string }[]).map((r) => r.id);
      for (const runId of runs) replayRunProjections(db, runId);
      const after = db
        .query("SELECT session_id, event_id, run_id, seq, idx, text FROM proj_search ORDER BY run_id, seq, idx")
        .all();
      expect(after).toEqual(before);
      expect(searchSessions(db, "replayme")).toEqual(hitsBefore);
      for (const runId of runs) expect(verifyProjections(db, runId)).toEqual({ ok: true, diffs: [] });
      backfillAllProjections(db);
      const refilled = db
        .query("SELECT session_id, event_id, run_id, seq, idx, text FROM proj_search ORDER BY run_id, seq, idx")
        .all();
      expect(refilled).toEqual(before);
    } finally {
      db.close();
    }
  });
});

describe("session-search-rewind", () => {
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
});
