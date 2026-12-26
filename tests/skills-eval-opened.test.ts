import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDbFacts } from "../evals/skills/runtime.ts";

const dir = mkdtempSync(join(tmpdir(), "koichi-skill-opened-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("a plain read of a skill file counts as opening it, unless it was refused", () => {
  const path = join(dir, "harness.db");
  const db = new Database(path);
  db.exec(
    "CREATE TABLE events (id INTEGER PRIMARY KEY, actor TEXT, kind TEXT, payload TEXT, tokens_in INTEGER, tokens_out INTEGER, cost_usd REAL, parent_id INTEGER)",
  );
  const add = (kind: string, payload: unknown, parent: number | null = null): number =>
    Number(
      db
        .query("INSERT INTO events (actor, kind, payload, parent_id) VALUES ('model', ?, ?, ?)")
        .run(kind, JSON.stringify(payload), parent).lastInsertRowid,
    );
  const read = (file: string): number => add("tool.proposed", { tool: "read_file", args: { path: file } });
  read("C:\\home\\.agents\\skills\\log-format\\SKILL.md");
  add("skill.opened", { who: "model", name: "semver-bumps" });
  add("tool.denied", { reason: "off" }, read("/home/.claude/skills/brief-notes/SKILL.md"));
  add("tool.result", { ok: false, proposalId: read("/home/.agents/skills/missing/SKILL.md") });
  read("src/skills/readme.md");
  db.close();
  const facts = readDbFacts(path, null);
  expect(facts.opened).toEqual(["log-format", "semver-bumps"]);
  expect(facts.openedByRead).toEqual(["log-format"]);
});
