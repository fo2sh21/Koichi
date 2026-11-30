import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SqlDb } from "../../src/core/sqlite.ts";
import { buildIndex } from "../../src/index/indexer.ts";
import { buildFileGraph, pageRank } from "../../src/index/rank.ts";
import { searchSymbols } from "../../src/index/search.ts";

const dirs: string[] = [];
const dbs: SqlDb[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function repo(files: Record<string, string>): Promise<SqlDb> {
  const root = mkdtempSync(join(tmpdir(), "lma-rank-"));
  const state = mkdtempSync(join(tmpdir(), "lma-rank-state-"));
  dirs.push(root, state);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  const { db } = await buildIndex(root, { stateDir: state, workers: 0 });
  dbs.push(db);
  return db;
}

const fileId = (db: SqlDb, path: string) => (db.query("SELECT id FROM files WHERE path = ?").get(path) as { id: number }).id;

test("search matches split words and prefixes, puts the exact name first and filters by kind", async () => {
  const db = await repo({
    "a.ts": "export function getUserName() {}\nexport class UserNameCache {}\nexport const username = 1;\n",
    "b.py": "def user_name_of(x):\n    return x\n",
  });
  expect(searchSymbols(db, "user name").map((h) => h.name).sort()).toEqual(["UserNameCache", "getUserName", "user_name_of"]);
  expect(searchSymbols(db, "getUserName")[0]!.handle).toBe("a.ts#getUserName");
  expect(searchSymbols(db, "UserN", { kind: "class" }).map((h) => h.handle)).toEqual(["a.ts#UserNameCache"]);
  expect(searchSymbols(db, "username")[0]!.handle).toBe("a.ts#username");
  expect(searchSymbols(db, "  ")).toEqual([]);
});

test("PageRank favours the file everyone calls, and focus pulls rank toward its neighbours", async () => {
  const db = await repo({
    "core.ts": "export function coreThing() {}\n",
    "leaf.ts": "export function leafThing() {}\n",
    "a.ts": "export function a() { coreThing(); }\n",
    "b.ts": "export function b() { coreThing(); }\n",
    "c.ts": "export function c() { coreThing(); leafThing(); }\n",
    "d.ts": "export function d() { leafThing(); }\n",
  });
  const g = buildFileGraph(db);
  const plain = pageRank(g);
  const core = plain.get(fileId(db, "core.ts"))!;
  for (const p of ["leaf.ts", "a.ts", "b.ts", "c.ts", "d.ts"]) expect(core).toBeGreaterThan(plain.get(fileId(db, p))!);
  const focused = pageRank(g, [fileId(db, "d.ts")]);
  expect(focused.get(fileId(db, "leaf.ts"))!).toBeGreaterThan(focused.get(fileId(db, "core.ts"))!);
  const total = [...plain.values()].reduce((a, b) => a + b, 0);
  expect(total).toBeCloseTo(1, 6);
});
