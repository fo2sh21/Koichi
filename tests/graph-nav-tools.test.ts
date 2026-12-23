import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph, parseCodeGraph } from "../src/config/code-graph-config.ts";
import { closeIndexServices } from "../src/index/services.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";
import type { ToolContext } from "../src/tools/contracts.ts";

const NAV = ["repo_map", "find_symbol", "outline", "read_symbol", "dependents"];
const dirs: string[] = [];
afterAll(async () => {
  await closeIndexServices();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test("navTools false drops the navigation tools and the start map, nothing else", () => {
  const on = effectiveCodeGraph({ navTools: true, repoMap: true }, undefined);
  const off = effectiveCodeGraph({ navTools: false, repoMap: true }, undefined);
  expect(on.navTools).toBeUndefined();
  expect(on.repoMap).toBe(true);
  expect(off).toEqual({ ...on, dependents: undefined, navTools: false, repoMap: false });
  const a = codeGraphRegistry(on);
  const b = codeGraphRegistry(off);
  expect([...a.tools.keys()].filter((t) => !b.tools.has(t)).sort()).toEqual([...NAV].sort());
  for (const t of NAV) expect(defaultCatalog().knownTools.has(t)).toBe(true);
  expect(effectiveCodeGraph({ tools: false, navTools: true }, undefined).navTools).toBeUndefined();
  expect(codeGraphRegistry(effectiveCodeGraph({ tools: false, navTools: true }, undefined)).tools.has("find_symbol")).toBe(false);
  expect(parseCodeGraph("p", { navTools: false }, [])).toEqual({ navTools: false });
  expect(() => parseCodeGraph("p", { navTools: "no" }, [])).toThrow("codeGraph.navTools must be a boolean");
});

test("without the navigation tools, outlines, usages and symbol names stay and nothing names an absent tool", async () => {
  const base = mkdtempSync(join(tmpdir(), "lma-nav-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  writeFileSync(join(root, "big.ts"), `export function widget(): number {\n${"  // x\n".repeat(400)}  return 1;\n}\n`);
  writeFileSync(join(root, "use.ts"), 'import { widget } from "./big";\nexport function run(): number {\n  return widget();\n}\n');
  const ctx = { projectRoot: root, stateDir } as ToolContext;
  const reg = codeGraphRegistry(effectiveCodeGraph({ navTools: false }, undefined));
  const read = reg.tools.get("read_file")!;
  const search = reg.tools.get("search_corpus")!;
  const outline = (await read.run({ path: "big.ts" }, ctx)) as { outline?: boolean; content: string };
  expect(outline.outline).toBe(true);
  expect(outline.content).toContain("start_line/end_line");
  const hit = (await search.run({ pattern: "widget" }, ctx)) as { usages: string; matches: { symbol?: string }[] };
  expect(hit.usages).toContain("use use.ts L3 in run");
  expect(hit.matches.some((m) => m.symbol === "use.ts#run")).toBe(true);
  const texts = [read.description, search.description, outline.content, JSON.stringify(hit)].join("\n");
  for (const t of ["repo_map", "find_symbol", "read_symbol"]) expect(texts).not.toContain(t);
});
