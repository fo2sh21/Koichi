import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dependentsView } from "../../src/index/dependents.ts";
import { fileLinks, importCircles, shortestCircle } from "../../src/index/links.ts";
import { closeIndexServices, indexServiceFor } from "../../src/index/services.ts";
import type { ToolContext } from "../../src/tools/contracts.ts";
import { dependentsTool } from "../../src/tools/code_graph.ts";

const base = mkdtempSync(join(tmpdir(), "lma-deps-"));
const root = join(base, "proj");
const stateDir = join(base, "state");
for (const d of ["lib", "other", "tests"]) mkdirSync(join(root, d), { recursive: true });
mkdirSync(stateDir);
const put = (rel: string, text: string) => writeFileSync(join(root, rel), text);
put("lib/core.ts", "export const LIMIT = 5;\nexport function load(): number {\n  return LIMIT;\n}\nexport class Box {\n  constructor() {\n    load();\n  }\n}\n");
put("mid.ts", 'import { load } from "./lib/core";\nexport function middle(): number {\n  return load();\n}\n');
put("top.ts", 'import { middle } from "./mid";\nexport function top(): number {\n  return middle();\n}\n');
put("far.ts", 'import { top } from "./top";\nexport const far = top();\n');
put("limits.ts", 'import {\n  LIMIT,\n} from "./lib/core";\nexport function cap(): number {\n  return LIMIT + 1;\n}\n');
put("boxes.ts", 'import { Box } from "./lib/core";\nexport function box(): Box {\n  return new Box();\n}\n');
put("loose.ts", "// any\nexport function loose(thing: any): void {\n  thing.load();\n}\n");
put("tests/mid.test.ts", 'import { middle } from "../mid";\ntest("m", () => {\n  middle();\n});\n');
put("other/helper.ts", "export function one(): void {}\n");
put("lib/helper.ts", "export function two(): void {}\n");
put("picks.ts", 'import * as h from "./lib/helper";\nexport const p = [h];\n');
put("calls.ts", 'import { two } from "./lib/helper";\nexport const c = two();\n');
put("a.ts", 'import { b } from "./b";\nexport function a(): void {\n  b();\n}\n');
put("b.ts", 'import { c3 } from "./c3";\nexport function b(): void {\n  c3();\n}\n');
put("c3.ts", 'import { a } from "./a";\nexport function c3(): void {\n  a();\n}\n');
put("path.ts", "export const sep = 1;\n");
put("node-user.ts", 'import { join } from "node:path";\nexport const j = join("a");\n');
const svc = indexServiceFor(root, stateDir, { watch: false });
beforeAll(() => svc.refresh());

afterAll(async () => {
  await closeIndexServices();
  rmSync(base, { recursive: true, force: true });
});

test("a symbol's dependents: direct users, then their users, then tests", async () => {
  const out = (await dependentsView(svc, "lib/core.ts#load")).split("\n");
  expect(out[0]).toBe("lib/core.ts#load: used directly by 3 files, through them by 2 more, tests: 1");
  expect(out).toContain("direct mid.ts L3 in middle");
  expect(out).toContain("direct lib/core.ts L7 in Box.constructor");
  expect(out).toContain("direct loose.ts L3 in loose (name match only)");
  expect(out).toContain("second top.ts through mid.ts#middle");
  expect(out).toContain("second boxes.ts through lib/core.ts#Box.constructor");
  expect(out).toContain("test tests/mid.test.ts through mid.ts#middle");
  expect(out.join("\n")).not.toContain("far.ts");
});

test("a constant that is named but never called still has its users", async () => {
  const out = await dependentsView(svc, "LIMIT");
  expect(out).toContain("direct limits.ts L5 in cap (named, not called)");
  expect(out).toContain("direct lib/core.ts L3 in load (named, not called)");
  expect(out).not.toContain("limits.ts L2");
});

test("a file's dependents; a file name shared by several files is said to be unclear", async () => {
  const mid = await dependentsView(svc, ".\\mid.ts");
  expect(mid).toContain("mid.ts: used directly by 1 file, through them by 1 more, tests: 1");
  expect(mid).toContain("second far.ts through top.ts");
  const helper = await dependentsView(svc, "lib/helper.ts");
  expect(helper).toContain("direct calls.ts");
  expect(helper).toContain("1 more file imports a file of this name, but there are several");
  expect(await dependentsView(svc, "helper.ts")).toStartWith('several files end in "helper.ts": lib/helper.ts, other/helper.ts');
  expect(await dependentsView(svc, "path.ts")).toStartWith("path.ts: used directly by 0 files");
  expect(await dependentsView(svc, "nothing_here")).toContain("no indexed file or symbol");
});

test("import circles", () => {
  const links = fileLinks(svc);
  const circles = importCircles(links);
  expect(circles.length).toBe(1);
  expect(shortestCircle(links, circles[0]!).map((i) => links.paths[i])).toEqual(["a.ts", "b.ts", "c3.ts"]);
});

test("the tool answers from the same lookup", async () => {
  const ctx = { projectRoot: root, stateDir } as ToolContext;
  expect(await dependentsTool.run({ target: "mid.ts" }, ctx)).toBe(await dependentsView(svc, "mid.ts"));
});
