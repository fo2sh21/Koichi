import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { sessionUsage } from "../src/core/session-projections.ts";
import { cachedPart } from "../src/daemon/sessions/commands.ts";

test("cachedPart splits input into cached and new", () => {
  expect(cachedPart(362094, 339127)).toBe(" (339127 cached, 22967 new)");
  expect(cachedPart(100, 0)).toBe("");
  expect(cachedPart(10, 40)).toBe(" (+40 cached)");
});

test("sessionUsage sums cache reads from model responses", () => {
  const db = openLog(join(mkdtempSync(join(tmpdir(), "cost-cached-")), "h.db"));
  startRun(db, "s1");
  const insert = db.query(
    "INSERT INTO events (run_id, parent_id, seq, actor, kind, payload_v, payload, tokens_in, tokens_out, cost_usd) VALUES (?, NULL, ?, 'kernel', ?, 1, ?, ?, ?, ?)",
  );
  insert.run("s1", 1, "model.response", JSON.stringify({ usage: { inputTokens: 1000, outputTokens: 10, cacheReadTokens: 900 } }), 1000, 10, 0.001);
  insert.run("s1", 2, "model.response", JSON.stringify({ usage: { inputTokens: 500, outputTokens: 5 } }), 500, 5, 0.0005);
  insert.run("s1", 3, "tool.result", JSON.stringify({ usage: { cacheReadTokens: 77 } }), null, null, null);
  const u = sessionUsage(db, "s1");
  expect(u).toEqual({ input: 1500, output: 15, cost: 0.0015, cached: 900 });
});
