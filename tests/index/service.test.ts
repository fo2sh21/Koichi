import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { eligibilityChecker } from "../../src/index/eligible.ts";
import { defaultWorkers, sharedParsePool } from "../../src/index/pool.ts";
import { IndexService } from "../../src/index/service.ts";

const dirs: string[] = [];
const services: IndexService[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) await s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(files: Record<string, string>): { root: string; state: string } {
  const root = mkdtempSync(join(tmpdir(), "lma-svc-"));
  const state = mkdtempSync(join(tmpdir(), "lma-svc-state-"));
  dirs.push(root, state);
  for (const [rel, text] of Object.entries(files)) put(root, rel, text);
  return { root, state };
}

function put(root: string, rel: string, text: string, bump = 0): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
  if (bump) utimesSync(join(root, rel), new Date(), new Date(Date.now() + bump));
}

function open(root: string, state: string): IndexService {
  const s = IndexService.open(root, { stateDir: state, workers: 0 });
  services.push(s);
  return s;
}

const handles = (s: IndexService) => (s.db.query("SELECT handle FROM nodes ORDER BY handle").all() as { handle: string }[]).map((r) => r.handle);

test("the first refresh is a full reconcile; a write re-indexes that file before returning", async () => {
  const { root, state } = setup({ ".gitignore": "dist/\n", "a.ts": "export function one() {}\n" });
  const s = open(root, state);
  expect(s.dirty).toBe(true);
  expect(await s.refresh()).toMatchObject({ indexed: 1 });
  expect(s.dirty).toBe(false);
  put(root, "a.ts", "export function two() {}\n", 5000);
  put(root, "dist/out.ts", "export function built() {}\n");
  put(root, ".env.ts", "export const k = 1;\n");
  expect(await s.onWrite([join(root, "a.ts"), join(root, "dist/out.ts"), join(root, ".env.ts"), join(tmpdir(), "elsewhere.ts")])).toMatchObject({ indexed: 1, removed: 0 });
  expect(handles(s)).toEqual(["a.ts#two"]);
});

test("verify re-indexes files whose stat changed and drops deleted ones", async () => {
  const { root, state } = setup({ "a.ts": "export function one() {}\n", "b.ts": "export function bee() {}\n" });
  const s = open(root, state);
  await s.refresh();
  put(root, "a.ts", "export function changed() {}\n", 5000);
  rmSync(join(root, "b.ts"));
  expect((await s.verify(["a.ts", "b.ts"])).sort()).toEqual(["a.ts", "b.ts"]);
  expect(handles(s)).toEqual(["a.ts#changed"]);
  expect(await s.verify(["a.ts"])).toEqual([]);
});

test("watcher hints queue single files; null names, bursts and git state force a full reconcile", async () => {
  const { root, state } = setup({ "a.ts": "export function one() {}\n" });
  const s = IndexService.open(root, { stateDir: state, workers: 0, burst: 3, burstWindowMs: 60_000 });
  services.push(s);
  await s.refresh();
  put(root, "b.ts", "export function bee() {}\n");
  s.hint("b.ts");
  s.hint(".git/objects/ab/cd");
  expect(await s.refresh()).toMatchObject({ indexed: 1 });
  expect(handles(s)).toEqual(["a.ts#one", "b.ts#bee"]);
  s.hint(String.raw`.git\HEAD`);
  expect(await s.refresh()).toHaveProperty("listed", 2);
  s.hint(null);
  expect(await s.refresh()).toHaveProperty("listed", 2);
  const b = IndexService.open(root, { stateDir: join(state, "b"), workers: 0, burst: 3, burstWindowMs: 60_000 });
  services.push(b);
  await b.refresh();
  for (const f of ["x.ts", "y.ts", "z.ts"]) b.hint(f);
  expect(await b.refresh()).not.toHaveProperty("listed");
  for (const f of ["x.ts", "y.ts", "z.ts", "w.ts"]) b.hint(f);
  expect(await b.refresh()).toHaveProperty("listed", 2);
});

test("the real watcher notices a new file", async () => {
  const { root, state } = setup({ "a.ts": "export function one() {}\n" });
  const s = open(root, state);
  await s.refresh();
  expect(s.startWatcher()).toBe(true);
  put(root, "new.ts", "export function fresh() {}\n");
  for (let i = 0; i < 100 && !s.dirty; i++) await new Promise((r) => setTimeout(r, 20));
  expect(s.dirty).toBe(true);
  await s.refresh();
  expect(handles(s)).toContain("new.ts#fresh");
});

test("eligibility follows ignore files, floor paths and languages", () => {
  const { root, state } = setup({ ".gitignore": "gen/\n*.gen.ts\n", "pkg/.gitignore": "local.ts\n", "a.ts": "", "pkg/local.ts": "", "x.gen.ts": "", "gen/a.ts": "", "doc.md": "", ".koichi/t.ts": "" });
  const ok = eligibilityChecker(root, { stateDir: state });
  expect(["a.ts", "pkg/local.ts", "x.gen.ts", "gen/a.ts", "doc.md", ".koichi/t.ts", "missing.ts"].map((r) => [r, ok(r)])).toEqual([
    ["a.ts", "typescript"],
    ["pkg/local.ts", null],
    ["x.gen.ts", null],
    ["gen/a.ts", null],
    ["doc.md", null],
    [".koichi/t.ts", null],
    ["missing.ts", null],
  ]);
});

test("projects share one set of parse workers, and closing one project leaves the others working", async () => {
  const { root, state } = setup(Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`p${i % 2}/f${i}.ts`, `export function f${i}() {}\n`])));
  const [a, b] = ["p0", "p1"].map((p) => IndexService.open(join(root, p), { stateDir: state })) as [IndexService, IndexService];
  services.push(a, b);
  const pool = sharedParsePool();
  try {
    expect(await Promise.all([a.refresh(), b.refresh()])).toMatchObject([{ indexed: 4 }, { indexed: 4 }]);
    expect(pool.live).toBeGreaterThan(0);
    expect(pool.live).toBeLessThanOrEqual(defaultWorkers());
  } finally {
    pool.close();
  }
  await a.close();
  put(join(root, "p1"), "late.ts", "export function late() {}\n");
  b.hint(null);
  expect(await b.refresh()).toMatchObject({ indexed: 1, refused: 0 });
  await b.close();
  const c = IndexService.open(join(root, "p0"), { stateDir: state });
  services.push(c);
  put(join(root, "p0"), "late.ts", "export function late() {}\n");
  expect(await c.refresh()).toMatchObject({ indexed: 1, refused: 0 });
});
