import { expect, test } from "bun:test";
import { cleanText } from "../src/context/recall/fts.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { scrubStringWithFlag, stripTerminalEscapes } from "../src/core/scrub.ts";
import { searchSessions } from "../src/core/session-search.ts";
import { cleanSearchSnippet, ensureSearchShapes } from "../src/core/session-search-index.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { renderCapturedText } from "../src/tools/run_cmd/exec.ts";

const TAIL = ["SYNTH9876543210", "abcdef"].join("");
const KEY = ["sk", "proj", TAIL].join("-");

test("sessions.search does not unmask or store ANSI-split value on disk", () => {
  const db = openLog(":memory:");
  try {
    ensureSearchShapes(db);
    const sessions = new SessionStore(db);
    const rec = sessions.create({ projectRoot: "C:/nonexistent-proj", mode: "build" });
    const runId = sessions.beginTurn(rec.sessionId).runId;
    startRun(db, runId);

    const split = `sk-\x1b[31mproj-${TAIL}`;
    appendTranscript(db, runId, [
      { source: "tool", item: { kind: "tool_result", toolCallId: "c1", ok: true, content: `output: ${split}` } },
    ]);

    const row = db.query("SELECT text FROM proj_search WHERE run_id = ?").get(runId) as { text: string } | null;
    expect(row?.text ?? "").not.toContain(KEY);
    expect(row?.text ?? "").not.toContain(TAIL);

    const hits = searchSessions(db, TAIL);
    expect(hits.map((h) => h.snippet).join("\n")).not.toContain(KEY);
    expect(cleanSearchSnippet(`out ${split}`)).not.toContain(TAIL);
  } finally {
    db.close();
  }
});

test("run_cmd renderCapturedText catches OSC, DCS, CSI-space, and backspace-split values", () => {
  expect(renderCapturedText(`sk-\x1b]0;title\x07proj-${TAIL}`)).not.toContain(TAIL);
  expect(renderCapturedText(`sk-\x1bPfoo\x1b\\proj-${TAIL}`)).not.toContain(TAIL);
  expect(renderCapturedText(`sk-\x1b[1 qproj-${TAIL}`)).not.toContain(TAIL);
  expect(renderCapturedText(`sk-\x08proj-${TAIL}`)).not.toContain(TAIL);
  expect(renderCapturedText("normal \x1b[32mok\x1b[0m\r\nline 2\r\n")).toBe("normal ok\nline 2\n");
});

test("cleanText and scrubStringWithFlag catch OSC backslash, C1 CSI, DCS/APC/PM/SOS, ZWSP, soft hyphen, and lone CR splits", () => {
  const cases = [
    `sk-\x1b]8;;file:///C:\\a\x07proj-${TAIL}`,
    `sk-\x1b_apc\x1b\\proj-${TAIL}`,
    `sk-\x1b^pm\x1b\\proj-${TAIL}`,
    `sk-\x1bXsos\x1b\\proj-${TAIL}`,
    `sk-\x9b31mproj-${TAIL}`,
    `sk-\u200bproj-${TAIL}`,
    `sk-\u00adproj-${TAIL}`,
    `sk-\rproj-${TAIL}`,
  ];
  for (const input of cases) {
    expect(cleanText(input)).not.toContain(TAIL);
    const once = scrubStringWithFlag(input).out;
    expect(once).not.toContain(TAIL);
    expect(once).toContain("[REDACTED:VALUE]");
    expect(scrubStringWithFlag(once).out).toBe(once);
  }
});

test("unclosed OSC does not hide a following value", () => {
  const input = `prefix \x1b]0;unclosed ${KEY}`;
  expect(scrubStringWithFlag(input).out).not.toContain(TAIL);
  expect(stripTerminalEscapes(input)).toContain(TAIL);
});

test("benign text without secrets stays byte-identical and newlines do not join across lines", () => {
  const crlf = "alpha\r\nbeta\r\ngamma\r\n";
  const colored = "build \x1b[32mpassed\x1b[0m in \x1b[1m12ms\x1b[0m";
  const emoji = "family: 👨‍👩‍👧‍👦 ok";
  const persian = "من می‌روم به خانه";
  const splitAcrossLf = `sk-\nproj-${TAIL}`;
  const splitAcrossCrlf = `sk-\r\nproj-${TAIL}`;

  for (const safe of [crlf, colored, emoji, persian, splitAcrossLf, splitAcrossCrlf]) {
    expect(scrubStringWithFlag(safe).out).toBe(safe);
    expect(scrubStringWithFlag(safe).matchedSecretValue).toBe(false);
  }
});

test("normal text in sessions.search remains searchable and unchanged", () => {
  const db = openLog(":memory:");
  try {
    ensureSearchShapes(db);
    const sessions = new SessionStore(db);
    const rec = sessions.create({ projectRoot: "C:/nonexistent-proj", mode: "build" });
    const runId = sessions.beginTurn(rec.sessionId).runId;
    startRun(db, runId);

    appendTranscript(db, runId, [
      { source: "tool", item: { kind: "tool_result", toolCallId: "c1", ok: true, content: "build succeeded cleanly" } },
    ]);

    const hits = searchSessions(db, "succeeded");
    expect(hits.length).toBe(1);
    expect(hits[0]!.snippet).toBe("build succeeded cleanly");
  } finally {
    db.close();
  }
});
