import { expect, test } from "bun:test";
import { EXTRACT_LANGS, extract, handles } from "../../src/index/extract.ts";

const brief = (r: Awaited<ReturnType<typeof extract>>) => r.defs.map((d) => `${d.kind} ${d.qualified} L${d.line}${d.local ? " local" : ""}`);

test("every language's queries compile against its grammar", async () => {
  for (const lang of EXTRACT_LANGS) expect((await extract(lang, "")).defs).toEqual([]);
});

test("typescript: declarations, members, overloads, default export and locals", async () => {
  const src = [
    'import { x } from "y";',
    "export const A = { k: 1 };",
    "export function f(a: number) { function inner() {} return g(a); }",
    "export class K {",
    "  n = 1;",
    "  constructor(private readonly s: string) {}",
    "  m(): void { new Z(); }",
    "  m(x?: number): void {}",
    "}",
    "export interface I { p: string; q(): void }",
    "export type T = string;",
    "export enum E { A }",
    'describe("d", () => { class Hidden {} });',
    "export default () => 1;",
  ].join("\n");
  const r = await extract("typescript", src);
  expect(brief(r)).toEqual([
    "constant A L2",
    "property A.k L2",
    "function f L3",
    "function f.inner L3 local",
    "class K L4",
    "field K.n L5",
    "constructor K.constructor L6",
    "field K.s L6",
    "method K.m L7",
    "method K.m L8",
    "interface I L10",
    "property I.p L10",
    "method I.q L10",
    "type T L11",
    "enum E L12",
    "class <arrow@L13>.Hidden L13 local",
    "function default L14",
  ]);
  expect(handles("a.ts", r.defs).filter((h) => h.includes("#K.m") || h.endsWith("default"))).toEqual(["a.ts#K.m", "a.ts#K.m~2", "a.ts#default"]);
  expect(r.refs.map((x) => `${x.kind} ${x.name} L${x.line}`)).toEqual(["call g L3", "class Z L7", "call describe L13"]);
  expect(r.parseErrors).toBe(0);
});

test("offsets are string indices, so non-ASCII text slices back to the declaration", async () => {
  const src = 'const é = "ü😀";\nexport function after() {}\n';
  const r = await extract("typescript", src);
  const d = r.defs.find((x) => x.name === "after")!;
  expect(src.slice(d.start, d.end)).toBe("function after() {}");
});

test("python: module constants and variables, class fields, methods, nested locals", async () => {
  const src = ["X = 1", "y = 2", "class C:", "    f = 3", "    @dec", "    def m(self):", "        def inner(): pass", "        call()", "def top(): pass", ""].join("\n");
  const r = await extract("python", src);
  expect(brief(r)).toEqual(["constant X L1", "variable y L2", "class C L3", "field C.f L4", "method C.m L6", "function C.m.inner L7 local", "function top L9"]);
  expect(r.refs.map((x) => x.name)).toEqual(["call"]);
});

test("javascript: anonymous default class, arrow constants, fields and constructor", async () => {
  const r = await extract("javascript", "export default class {}\nconst a = () => 1;\nclass Q { x = 1; constructor() {} }\n");
  expect(brief(r)).toEqual(["class default L1", "function a L2", "class Q L3", "field Q.x L3", "constructor Q.constructor L3"]);
});

test("a broken file still yields its intact declarations and counts the error regions", async () => {
  const r = await extract("typescript", "export function ok() {}\nexport function bad( {\n");
  expect(r.defs.some((d) => d.name === "ok")).toBe(true);
  expect(r.parseErrors).toBeGreaterThan(0);
});

test("import stems name the imported file the way file stems name files", async () => {
  const { fileStem, importStems } = await import("../../src/index/extract.ts");
  expect(importStems("typescript", ["import { a } from '../utils/shared.utils';", 'const x = require("./foo/index.js");', "import './side.mjs';", "await import('pkg/bar.ts');", "const transform = 'q';"].join("\n"))).toEqual(["bar", "foo", "shared.utils", "side"]);
  expect(importStems("python", ["from poetry.core.packages import Package", "import os.path", "from . import config, utils", "from .. import (a, b)"].join("\n"))).toEqual(["a", "b", "config", "packages", "path", "utils"]);
  expect(["src/utils/shared.utils.ts", "src/foo/index.ts", "types/x.d.ts", "pkg/__init__.py", "a/B.tsx"].map(fileStem)).toEqual(["shared.utils", "foo", "x", "pkg", "b"]);
});
