import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { IndexService } from "../../src/index/service.ts";
import { findSymbolView, outlineView, readSymbolView, repoMapView } from "../../src/index/views.ts";

const dirs: string[] = [];
const services: IndexService[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) await s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const STORE = [
  'import { load } from "./load";',
  "",
  "export class UserStore {",
  "  private cache = new Map<string, string>();",
  "",
  "  getUserName(id: string): string {",
  "    const hit = this.cache.get(id);",
  "    if (hit) return hit;",
  "    return load(id);",
  "  }",
  "}",
  "",
  "export function helper() { return 1; }",
  "",
].join("\n");

function put(root: string, rel: string, text: string, bump = 0): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
  if (bump) utimesSync(join(root, rel), new Date(), new Date(Date.now() + bump));
}

function svc(files: Record<string, string>): { s: IndexService; root: string } {
  const root = mkdtempSync(join(tmpdir(), "lma-views-"));
  const state = mkdtempSync(join(tmpdir(), "lma-views-state-"));
  dirs.push(root, state);
  for (const [rel, text] of Object.entries(files)) put(root, rel, text);
  const s = IndexService.open(root, { stateDir: state, workers: 0 });
  services.push(s);
  return { s, root };
}

test("find_symbol lists handle, kind, span and signature", async () => {
  const { s } = svc({ "src/store.ts": STORE, "src/load.ts": "export function load(id: string) { return id; }\n" });
  expect(await findSymbolView(s, "user name")).toBe("src/store.ts#UserStore.getUserName  method  L6-10  getUserName(id: string): string");
  expect(await findSymbolView(s, "nothingLikeThis")).toBe('no symbol matches "nothingLikeThis"');
});

test("outline shows the file with bodies elided, and a class at depth 0 folds", async () => {
  const { s } = svc({ "src/store.ts": STORE });
  expect(await outlineView(s, "src/store.ts")).toBe(
    ["src/store.ts  14 lines", 'import { load } from "./load";', "", "export class UserStore {", "  private cache = new Map<string, string>();", "", "  getUserName(id: string): string {", "    ⋯ L7-9 (3 lines)", "  }", "}", "", "export function helper() { return 1; }", ""].join("\n"),
  );
  expect(await outlineView(s, "src/store.ts", 0)).toContain("export class UserStore {\n  ⋯ L4-10 (7 lines)\n}");
  expect(await outlineView(s, "src/store.ts#UserStore.getUserName")).toBe("src/store.ts#UserStore.getUserName  method  L6-10\n  getUserName(id: string): string {\n    ⋯ L7-9 (3 lines)\n  }");
  expect(await outlineView(s, "src")).toBe("src/\n  store.ts: UserStore, helper");
});

test("read_symbol returns the exact current lines, re-indexing a file changed on disk first", async () => {
  const { s, root } = svc({ "src/store.ts": STORE });
  expect(await readSymbolView(s, "src/store.ts#helper")).toBe("src/store.ts#helper  function  L13-13\nexport function helper() { return 1; }");
  put(root, "src/store.ts", `// moved\n${STORE}`, 5000);
  expect(await readSymbolView(s, "src/store.ts#helper")).toBe("src/store.ts#helper  function  L14-14\nexport function helper() { return 1; }");
  expect(await readSymbolView(s, "src/store.ts#gone")).toContain("no symbol src/store.ts#gone");
});

test("a file with parse errors outlines from its last good symbols and read_symbol refuses stale spans", async () => {
  const { s, root } = svc({ "a.ts": "export function good() {\n  return 1;\n}\n" });
  await s.refresh();
  put(root, "a.ts", "export function good() {\n  return 1;\n}\nexport function bad( {\n", 5000);
  expect(await outlineView(s, "a.ts")).toBe("a.ts has parse errors; symbols from the last good parse:\na.ts#good  function  L1-3  export function good()");
  expect(await readSymbolView(s, "a.ts#good")).toContain("parse errors");
});

test("repo_map ranks the shared file first and folds what does not fit", async () => {
  const files: Record<string, string> = { "lib/core.ts": "export function coreThing() {}\n" };
  for (let i = 0; i < 30; i++) files[`app/f${i}.ts`] = `export function f${i}() { coreThing(); }\n`;
  const { s } = svc(files);
  const map = await repoMapView(s, [], 60);
  expect(map.split("\n").slice(0, 2)).toEqual(["app/", expect.stringMatching(/^ {2}f\d+\.ts: f\d+$/)]);
  expect(map).toContain("lib/\n  core.ts: coreThing");
  expect(map).toMatch(/⋯ \+\d+ more files/);
});
