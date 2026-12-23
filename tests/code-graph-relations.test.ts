import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph, parseCodeGraph } from "../src/config/code-graph-config.ts";
import { renderUsages, usagesOf } from "../src/index/relations.ts";
import { closeIndexServices, indexServiceFor } from "../src/index/services.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";
import type { ToolContext } from "../src/tools/contracts.ts";
import { compactListing } from "../src/tools/list-dir-compact.ts";
import { makeReadFileRangeTool } from "../src/tools/read-file-outline.ts";
import { hashFileSync } from "../src/tools/read-set.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { searchCorpusSymbolsPlainTool, searchCorpusSymbolsTool } from "../src/tools/search-corpus-symbols.ts";
import { rememberSeen, seenCovers, seenSpanOf, type SeenReads } from "../src/tools/seen-reads.ts";

const dirs: string[] = [];
afterAll(async () => {
  await closeIndexServices();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function project(): { root: string; ctx: ToolContext } {
  const base = mkdtempSync(join(tmpdir(), "lma-cg-rel-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  for (const d of ["src", "tests", "other"]) mkdirSync(join(root, d), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "src", "classify.ts"), "export function finalClass(x: number): number {\n  return x + 1;\n}\n");
  writeFileSync(join(root, "src", "chain.ts"), 'import { finalClass } from "./classify";\n\nexport function check(n: number): number {\n  return finalClass(n) * 2;\n}\n');
  writeFileSync(join(root, "tests", "classify.test.ts"), 'import { finalClass } from "../src/classify";\nfinalClass(1);\n');
  writeFileSync(join(root, "other", "dup.ts"), "export function finalClass(): void {}\n");
  writeFileSync(join(root, "other", "user.ts"), "export function useDup(): void {\n  finalClass();\n}\n");
  return { root, ctx: { projectRoot: root, stateDir } as ToolContext };
}

test("usages group callers and tests and flag name-only matches", async () => {
  const { ctx } = project();
  const u = (await usagesOf(indexServiceFor(ctx.projectRoot, ctx.stateDir!), "finalClass"))!;
  expect(u.defs.map((d) => d.handle)).toEqual(["other/dup.ts#finalClass", "src/classify.ts#finalClass"]);
  expect(u.callers.map((c) => [c.path, c.symbols, c.byName])).toEqual([
    ["src/chain.ts", ["src/chain.ts#check"], false],
    ["other/user.ts", ["other/user.ts#useDup"], true],
  ]);
  expect(u.tests.map((t) => t.path)).toEqual(["tests/classify.test.ts"]);
  const text = renderUsages(u);
  expect(text.split("\n")[0]).toBe("finalClass: 2 definitions, used in 2 files and 1 test file");
  expect(text).toContain("use src/chain.ts L4 in check");
  expect(text).toContain("use other/user.ts L2 in useDup (name match only)");
});

test("an exact-name search carries usages; regex searches and the plain variant do not", async () => {
  const { ctx } = project();
  const hit = (await searchCorpusSymbolsTool.run({ pattern: "finalClass" }, ctx)) as { usages?: string };
  expect(hit.usages).toContain("def src/classify.ts#finalClass L1-3");
  expect(((await searchCorpusSymbolsTool.run({ pattern: "final.*", regex: true }, ctx)) as { usages?: string }).usages).toBeUndefined();
  expect(((await searchCorpusSymbolsPlainTool.run({ pattern: "finalClass" }, ctx)) as { usages?: string }).usages).toBeUndefined();
});

test("a range read names who uses the symbols defined in it", async () => {
  const { ctx } = project();
  const tool = makeReadFileRangeTool({ outline: true, symbols: true, relations: true });
  const r = (await tool.run({ path: "src/classify.ts", start_line: 1, end_line: 3 }, ctx)) as { relations?: string[] };
  expect(r.relations).toEqual(["used by: src/chain.ts#check", "tests: tests/classify.test.ts"]);
});

test("a re-read of unchanged lines already seen returns a stub unless reread is set", async () => {
  const { root, ctx } = project();
  const abs = join(root, "src", "chain.ts");
  const seen: SeenReads = new Map();
  rememberSeen(seen, abs, hashFileSync(abs)!, 1, 5);
  const tool = makeReadFileRangeTool({ outline: false, symbols: false });
  const c = { ...ctx, seen };
  expect(await tool.run({ path: "src/chain.ts", start_line: 2, end_line: 4 }, c)).toMatchObject({ unchanged: true, lines: "2-4 of 6" });
  expect(await tool.run({ path: "src/chain.ts", start_line: 2, end_line: 6 }, c)).toMatchObject({ lines: "2-6 of 6" });
  expect(await tool.run({ path: "src/chain.ts", start_line: 2, end_line: 4, reread: true }, c)).toMatchObject({ lines: "2-4 of 6" });
  writeFileSync(abs, "changed\n");
  expect(await tool.run({ path: "src/chain.ts", start_line: 1, end_line: 1 }, c)).toMatchObject({ content: "changed" });
});

test("seen spans join adjacent reads and come only from complete outputs", () => {
  const seen: SeenReads = new Map();
  rememberSeen(seen, "a", "h", 1, 10);
  rememberSeen(seen, "a", "h", 11, 20);
  expect(seenCovers(seen, "a", "h", 5, 18)).toBe(true);
  expect(seenCovers(seen, "a", "h", 5, 21)).toBe(false);
  expect(seenCovers(seen, "a", "other", 5, 6)).toBe(false);
  expect(seenSpanOf({ lines: "3-9 of 40", truncated: false, content: "x" })).toEqual({ from: 3, to: 9 });
  expect(seenSpanOf({ content: "a\nb\nc", truncated: false })).toEqual({ from: 1, to: 3 });
  expect(seenSpanOf({ lines: "3-9 of 40", truncated: true, content: "x" })).toBeNull();
  expect(seenSpanOf({ outline: true, content: "x" })).toBeNull();
});

test("compact listings put one directory per line", () => {
  expect(
    compactListing([
      { path: "src", type: "dir" },
      { path: "README.md", type: "file", size: 10 },
      { path: "src/a.ts", type: "file", size: 5 },
      { path: "src/lib", type: "dir" },
    ]),
  ).toBe("./: src/  README.md\nsrc/: a.ts  lib/");
});

test("relations, seenReads and compactListDir switch off one at a time", () => {
  const warnings: string[] = [];
  const raw = parseCodeGraph("t", { navTools: true, relations: false, seenReads: false, compactListDir: false }, warnings);
  expect(warnings).toEqual([]);
  const cg = effectiveCodeGraph(raw, undefined);
  expect({ r: cg.relations, s: cg.seenReads, c: cg.compactListDir }).toEqual({ r: false, s: false, c: false });
  const reg = codeGraphRegistry(cg);
  expect(reg.tools.get("list_dir")).toBe(defaultRegistry().tools.get("list_dir")!);
  expect(reg.tools.get("search_corpus")).toBe(searchCorpusSymbolsPlainTool);
  const on = codeGraphRegistry(effectiveCodeGraph({ navTools: true }, undefined));
  expect(on.tools.get("search_corpus")).toBe(searchCorpusSymbolsTool);
  expect(on.tools.get("list_dir")!.description).toContain("One line per directory");
  const off = effectiveCodeGraph({ enabled: false }, undefined);
  expect("seenReads" in off || "relations" in off || "compactListDir" in off).toBe(false);
});
