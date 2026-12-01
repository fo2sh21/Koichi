import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph, parseCodeGraph } from "../src/config/code-graph-config.ts";
import { compilePrefix } from "../src/context/compiler.ts";
import { taskFocusFiles } from "../src/index/focus.ts";
import { closeIndexServices, indexServiceFor } from "../src/index/services.ts";
import { outlineView } from "../src/index/views.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";
import type { ToolContext } from "../src/tools/contracts.ts";
import { makeReadFileRangeTool } from "../src/tools/read-file-outline.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { searchCorpusSymbolsTool } from "../src/tools/search-corpus-symbols.ts";

const dirs: string[] = [];
afterAll(async () => {
  await closeIndexServices();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const SANITIZE = [
  'import { a } from "./a";',
  "import {",
  "  b,",
  "  c,",
  '} from "./c";',
  "",
  "export function stripProtoKeys(obj: Record<string, unknown>): void {",
  "  delete obj.__proto__;",
  "  delete obj.constructor;",
  "  return;",
  "}",
  "",
].join("\n");

function project(): { root: string; stateDir: string; ctx: ToolContext } {
  const base = mkdtempSync(join(tmpdir(), "lma-cg-fixes-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, "src", "utils"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "src", "utils", "sanitize.ts"), SANITIZE);
  writeFileSync(join(root, "src", "other.ts"), "export function unrelatedThing() {\n  return 1;\n}\n");
  return { root, stateDir, ctx: { projectRoot: root, stateDir } as ToolContext };
}

test("file outlines fold a leading import block into one line", async () => {
  const { root, stateDir } = project();
  const text = await outlineView(indexServiceFor(root, stateDir), "src/utils/sanitize.ts");
  expect(text.split("\n").slice(0, 3)).toEqual(["src/utils/sanitize.ts  12 lines", "⋯ L1-5 imports (5 lines)", ""]);
});

test("the repo map focus comes from words in the task", async () => {
  const { root, stateDir } = project();
  const svc = indexServiceFor(root, stateDir);
  await svc.refresh();
  expect(taskFocusFiles(svc, "Payload sanitisation leaves proto keys in nested objects. Fix it.")).toEqual(["src/utils/sanitize.ts"]);
  expect(taskFocusFiles(svc, "Look at src/other.ts first.")[0]).toBe("src/other.ts");
  expect(taskFocusFiles(svc, "the and for")).toEqual([]);
});

test("search hits and range reads name the enclosing symbol", async () => {
  const { ctx } = project();
  const found = (await searchCorpusSymbolsTool.run({ pattern: "constructor" }, ctx)) as { matches: { path: string; symbol?: string }[] };
  expect(found.matches.find((m) => m.path === "src/utils/sanitize.ts")?.symbol).toBe("src/utils/sanitize.ts#stripProtoKeys");
  const tool = makeReadFileRangeTool({ outline: true, symbols: true });
  const r = (await tool.run({ path: "src/utils/sanitize.ts", start_line: 8, end_line: 9 }, ctx)) as { lines: string; symbols?: string[] };
  expect(r).toMatchObject({ lines: "8-9 of 12", symbols: ["src/utils/sanitize.ts#stripProtoKeys"] });
  const plain = (await makeReadFileRangeTool({ outline: false, symbols: false }).run({ path: "src/utils/sanitize.ts", start_line: 8, end_line: 9 }, ctx)) as Record<string, unknown>;
  expect(plain.symbols).toBeUndefined();
});

test("tools: false gives ranged read_file only: no graph tools, map, outline or guidance", () => {
  const warnings: string[] = [];
  const raw = parseCodeGraph("t", { enabled: true, tools: false }, warnings);
  expect(warnings).toEqual([]);
  const cg = effectiveCodeGraph(raw, undefined);
  expect({ tools: cg.tools, repoMap: cg.repoMap, outlineFirstRead: cg.outlineFirstRead }).toEqual({ tools: false, repoMap: false, outlineFirstRead: false });
  const reg = codeGraphRegistry(cg);
  expect(reg.tools.has("find_symbol")).toBe(false);
  expect(reg.tools.get("search_corpus")).toBe(defaultRegistry().tools.get("search_corpus")!);
  expect(reg.tools.get("read_file")!.description).toContain("start_line");
  expect(compilePrefix(reg)).not.toContain("Code navigation");
  const full = codeGraphRegistry(effectiveCodeGraph(undefined, undefined));
  expect(full.tools.get("search_corpus")!.description).toContain("enclosing symbol");
});
