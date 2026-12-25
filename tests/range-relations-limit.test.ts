import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeIndexServices } from "../src/index/services.ts";
import { makeReadFileRangeTool } from "../src/tools/read-file-outline.ts";

const dirs: string[] = [];
afterEach(async () => {
  await closeIndexServices();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("read_file range relations find a used function even when short constants come first", async () => {
  const base = mkdtempSync(join(tmpdir(), "range-rel-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const shorts = ["a", "b", "c", "d", "e", "f"];
  const body = [
    ...shorts.map((n, i) => `export const ${n} = ${i};`),
    "export function target(x: number): number {",
    "  return x + 1;",
    "}",
    "",
  ].join("\n");
  writeFileSync(join(root, "src", "range.ts"), body);
  writeFileSync(join(root, "src", "main.ts"), `import { target, a } from "./range";\nexport function run(): number {\n  return target(a);\n}\n`);
  const tool = makeReadFileRangeTool({ outline: true, symbols: true, relations: true, definitions: true });
  const out = (await tool.run({ path: "src/range.ts", start_line: 1, end_line: 9 }, { projectRoot: root, stateDir })) as {
    relations?: string[];
  };
  const rel = (out.relations ?? []).join("\n");
  expect(rel).toContain("used by");
  expect(rel).toContain("src/main.ts");
}, 30000);

test("read_file range relations name the symbols they did not look up", async () => {
  const base = mkdtempSync(join(tmpdir(), "range-rel-more-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const names = Array.from({ length: 8 }, (_, i) => `func${i}`);
  writeFileSync(join(root, "src", "many.ts"), names.map((n) => `export function ${n}(): void {}`).join("\n") + "\n");
  const tool = makeReadFileRangeTool({ outline: true, symbols: true, relations: true, definitions: true });
  const out = (await tool.run({ path: "src/many.ts", start_line: 1, end_line: 8 }, { projectRoot: root, stateDir })) as { relations?: string[] };
  expect(out.relations ?? []).toContain("not looked up: func6, func7");
}, 30000);
