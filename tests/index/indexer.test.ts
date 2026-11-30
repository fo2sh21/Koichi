import { afterEach, expect, spyOn, test } from "bun:test";
import * as cp from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SqlDb } from "../../src/core/sqlite.ts";
import { buildIndex, indexRepo } from "../../src/index/indexer.ts";
import { splitIdentifier, unpackLines } from "../../src/index/store.ts";

const dirs: string[] = [];
const dbs: SqlDb[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function put(root: string, rel: string, text: string, bump = 0): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
  if (bump) utimesSync(join(root, rel), new Date(), new Date(Date.now() + bump));
}

async function build(root: string, state: string) {
  const r = await buildIndex(root, { stateDir: state });
  dbs.push(r.db);
  return r;
}

const handlesOf = (db: SqlDb) => (db.query("SELECT handle FROM nodes ORDER BY handle").all() as { handle: string }[]).map((r) => r.handle);

test("indexes defs, refs and FTS; reruns skip unchanged files and follow edits and deletes", async () => {
  const root = tmp("lma-idx-repo-");
  const state = tmp("lma-idx-state-");
  put(root, "src/user.ts", "export class UserStore {\n  getUserName(): string { return load(); }\n}\nexport function load() { return load(); }\n");
  put(root, "src/util.py", "def parse_config(path):\n    return path\n");
  const { db, stats } = await build(root, state);
  expect(stats).toMatchObject({ listed: 2, indexed: 2, unchanged: 0 });
  expect(handlesOf(db)).toEqual(["src/user.ts#UserStore", "src/user.ts#UserStore.getUserName", "src/user.ts#load", "src/util.py#parse_config"]);
  const hit = db.query("SELECT n.handle FROM nodes_fts f JOIN nodes n ON n.id = f.rowid WHERE nodes_fts MATCH ? ").all('split:"user name"') as { handle: string }[];
  expect(hit.map((h) => h.handle)).toEqual(["src/user.ts#UserStore.getUserName"]);
  const ref = db.query("SELECT r.lines FROM refs r JOIN names n ON n.id = r.name_id WHERE n.text = 'load'").get() as { lines: Uint8Array };
  expect(unpackLines(ref.lines)).toEqual([2, 4]);

  expect(await indexRepo(db, root, { stateDir: state })).toMatchObject({ unchanged: 2, indexed: 0, removed: 0 });

  put(root, "src/user.ts", "export function renamed() {}\n", 5000);
  rmSync(join(root, "src/util.py"));
  expect(await indexRepo(db, root, { stateDir: state })).toMatchObject({ indexed: 1, removed: 1 });
  expect(handlesOf(db)).toEqual(["src/user.ts#renamed"]);
  expect(db.query("SELECT count(*) AS c FROM nodes_fts WHERE nodes_fts MATCH 'parse'").get()).toEqual({ c: 0 });
});

test("a file that stops parsing keeps its last good nodes and is flagged", async () => {
  const root = tmp("lma-idx-repo-");
  const state = tmp("lma-idx-state-");
  put(root, "a.ts", "export function good() {}\n");
  const { db } = await build(root, state);
  put(root, "a.ts", "export function good() {}\nexport function broken( {\n", 5000);
  expect(await indexRepo(db, root, { stateDir: state })).toMatchObject({ flagged: 1, indexed: 0 });
  put(root, "a.ts", "export function good() {}\nexport function still( {\n", 9000);
  expect(await indexRepo(db, root, { stateDir: state })).toMatchObject({ flagged: 1, indexed: 0 });
  expect(handlesOf(db)).toEqual(["a.ts#good"]);
  expect(db.query("SELECT parse_errors > 0 AS bad, stale FROM files").get()).toEqual({ bad: 1, stale: 1 });
  put(root, "a.ts", "export function fixed() {}\n", 13000);
  await indexRepo(db, root, { stateDir: state });
  expect(handlesOf(db)).toEqual(["a.ts#fixed"]);
  expect(db.query("SELECT parse_errors, stale FROM files").get()).toEqual({ parse_errors: 0, stale: 0 });
});

test("floor files never reach the index and a full index starts no child process", async () => {
  const root = tmp("lma-idx-repo-");
  const state = join(root, "state");
  put(root, "ok.ts", "export const fine = 1;\n");
  put(root, ".env.ts", "export const SECRET_TOKEN_VALUE = 'floor-canary-value';\n");
  put(root, ".koichi/tool.ts", "export const floorCanary = 1;\n");
  put(root, ".git/hooks/pre.js", "function floorCanary() {}\n");
  put(root, "state/x.ts", "export const floorCanary = 2;\n");
  const spies = [spyOn(cp, "spawn"), spyOn(cp, "spawnSync"), spyOn(cp, "execFile"), spyOn(cp, "execFileSync"), spyOn(cp, "exec"), spyOn(cp, "execSync")];
  try {
    const { db, path } = await build(root, state);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    expect(handlesOf(db)).toEqual(["ok.ts#fine"]);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const bytes = readFileSync(path).toString("latin1");
    expect(bytes.includes("floorCanary")).toBe(false);
    expect(bytes.includes("SECRET_TOKEN_VALUE")).toBe(false);
    expect(bytes.includes(".env")).toBe(false);
  } finally {
    for (const s of spies) s.mockRestore();
  }
});

test("identifier splitting covers camel, Pascal, acronyms and snake case", () => {
  expect(splitIdentifier("getUserName")).toBe("get user name");
  expect(splitIdentifier("HTTPServerError")).toBe("http server error");
  expect(splitIdentifier("parse_config_v2")).toBe("parse config v2");
});
