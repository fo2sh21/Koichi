import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SqlDb } from "../../src/core/sqlite.ts";
import { indexPath, openIndex, removeIndexFiles } from "../../src/index/schema.ts";

function count(db: SqlDb): unknown {
  return db.query("SELECT count(*) AS c FROM names").get();
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "lma-idx-schema-"));
  dirs.push(d);
  return d;
}

test("the index lives under the state dir, keyed by root", () => {
  const state = tmp();
  const a = indexPath(state, tmp());
  const b = indexPath(state, tmp());
  expect(a.startsWith(join(state, "index"))).toBe(true);
  expect(a).not.toBe(b);
  expect(a).toMatch(/[0-9a-f]{16}\.db$/);
});

test("reopening keeps the index; a version bump forces a rebuild", () => {
  const state = tmp();
  const root = tmp();
  const first = openIndex(state, root);
  expect(first.rebuilt).toBe(true);
  first.db.exec("INSERT INTO names(text) VALUES ('kept')");
  first.db.close();
  const second = openIndex(state, root);
  expect(second.rebuilt).toBe(false);
  expect(count(second.db)).toEqual({ c: 1 });
  second.db.exec("UPDATE index_meta SET value = '0' WHERE key = 'schemaVersion'");
  second.db.close();
  const third = openIndex(state, root);
  expect(third.rebuilt).toBe(true);
  expect(count(third.db)).toEqual({ c: 0 });
  third.db.exec("UPDATE index_meta SET value = '0' WHERE key = 'queriesVersion'");
  third.db.close();
  const fourth = openIndex(state, root);
  expect(fourth.rebuilt).toBe(true);
  fourth.db.close();
});

test("a corrupt file is replaced", async () => {
  const state = tmp();
  const root = tmp();
  const { db, path } = openIndex(state, root);
  db.close();
  removeIndexFiles(path);
  await Bun.write(path, "not a database");
  const again = openIndex(state, root);
  expect(again.rebuilt).toBe(true);
  again.db.close();
});
