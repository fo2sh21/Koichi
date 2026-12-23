import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { graphReport, REPORT_CHARS } from "../../src/index/graph-report.ts";
import type { IndexService } from "../../src/index/service.ts";
import { closeIndexServices, indexServiceFor } from "../../src/index/services.ts";

const base = mkdtempSync(join(tmpdir(), "lma-report-"));
const root = join(base, "proj");
const stateDir = join(base, "state");
for (const d of ["lib", "tests", "gen"]) mkdirSync(join(root, d), { recursive: true });
mkdirSync(stateDir);
const put = (rel: string, text: string) => writeFileSync(join(root, rel), text);
put("lib/core.ts", 'import { round } from "./num";\nexport function load(): number {\n  return round(2);\n}\n');
put("lib/num.ts", "export function round(n: number): number {\n  return n | 0;\n}\n");
put("mid.ts", 'import { load } from "./lib/core";\nexport function middle(): number {\n  return load();\n}\n');
put("tests/core.test.ts", 'import { load } from "../lib/core";\ntest("l", () => {\n  load();\n});\n');
put("a.ts", 'import { b } from "./b";\nexport function a(): void {\n  b();\n}\n');
put("b.ts", 'import { a } from "./a";\nexport function b(): void {\n  a();\n}\n');
put("main.go", "package main\n");
put("huge.ts", `export const huge = 1;\n${"// filler line\n".repeat(80_000)}`);
for (let i = 0; i < 8; i++) put(`gen/part${i}.ts`, "export function twin(): void {}\n");
const svc = indexServiceFor(root, stateDir, { watch: false });

afterAll(async () => {
  await closeIndexServices();
  rmSync(base, { recursive: true, force: true });
});

test("a symbol report says where it is defined, who uses it, what it uses and which tests reach it", async () => {
  const { text, found } = await graphReport(svc, "load");
  const lines = text.split("\n");
  expect(found).toBe(true);
  expect(lines).toContain("defined lib/core.ts#load L2-4");
  expect(lines).toContain("direct mid.ts L3 in middle");
  expect(lines.some((l) => l.startsWith("test tests/core.test.ts"))).toBe(true);
  expect(lines).toContain("uses lib/num.ts#round L1");
});

test("a file report lists the files it uses", async () => {
  const lines = (await graphReport(svc, "lib/core.ts")).text.split("\n");
  expect(lines).toContain("direct mid.ts");
  expect(lines).toContain("uses lib/num.ts");
});

test("the project map shows the most used files, import circles and what is not covered", async () => {
  const { text, found } = await graphReport(svc, "");
  expect(found).toBe(true);
  expect(text).toContain("lib/core.ts: used by 2, uses 1");
  expect(text).toContain("2 files, for example a.ts -> b.ts -> a.ts");
  expect(text).toContain("(1 file too large to index)");
  expect(text).toContain("1 Go");
});

test("a miss offers close names and is not marked as found", async () => {
  const r = await graphReport(svc, "roun");
  expect(r.found).toBe(false);
  expect(r.text).toContain("Close names: round.");
});

test("a name with many definitions gets the grouped answer", async () => {
  const r = await graphReport(svc, "twin");
  expect(r.text).toContain("8");
  expect(r.text).toContain("Run /graph with one path#Name");
  expect(r.text.length).toBeLessThanOrEqual(REPORT_CHARS + 100);
});

test("an index that is not ready in time says so instead of hanging", async () => {
  const slow = { refresh: () => new Promise(() => {}) } as unknown as IndexService;
  const r = await graphReport(slow, "", 5);
  expect(r).toEqual({ text: "Still indexing this project; run /graph again in a moment.", found: false });
});
