import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { rangeDefinitions } from "../src/index/definitions.ts";
import { closeIndexServices, indexServiceFor } from "../src/index/services.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";
import type { ToolContext } from "../src/tools/contracts.ts";
import { makeReadFileRangeTool } from "../src/tools/read-file-outline.ts";
import { hashFileSync } from "../src/tools/read-set.ts";
import { rememberSeen, type SeenReads } from "../src/tools/seen-reads.ts";

const dirs: string[] = [];
afterAll(async () => {
  await closeIndexServices();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function project(): { root: string; ctx: ToolContext } {
  const base = mkdtempSync(join(tmpdir(), "lma-cg-defs-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  for (const d of ["src", "other"]) mkdirSync(join(root, d), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "src", "price.ts"), "export const TAX = 0.2;\n\nexport function withTax(n: number): number {\n  return n * (1 + TAX);\n}\n");
  writeFileSync(join(root, "src", "cart.ts"), "export class Cart {\n  total(): number {\n    return 1;\n  }\n}\n");
  writeFileSync(join(root, "other", "dup.ts"), "export function render(): void {}\n");
  writeFileSync(join(root, "other", "dup2.ts"), "export function render(): void {}\n");
  writeFileSync(join(root, "other", "helper.ts"), "export function onlyHere(x: number): number {\n  return x;\n}\n");
  writeFileSync(
    join(root, "src", "checkout.ts"),
    [
      'import { withTax } from "./price";',
      'import { Cart } from "./cart";',
      "",
      "export function checkout(c: Cart): number {",
      "  // render withTax onlyHere in a comment",
      '  const label = "render onlyHere";',
      "  render();",
      "  return withTax(c.total()) + onlyHere(1) + local();",
      "}",
      "",
      "function local(): number {",
      "  return 0;",
      "}",
      "",
    ].join("\n"),
  );
  return { root, ctx: { projectRoot: root, stateDir } as ToolContext };
}

test("a range lists outside definitions it uses, imports first, skipping ambiguous names and comments", async () => {
  const { ctx } = project();
  const defs = await rangeDefinitions(indexServiceFor(ctx.projectRoot, ctx.stateDir!), "src/checkout.ts", 4, 9);
  expect(defs.map((d) => [d.handle, d.via])).toEqual([
    ["src/cart.ts#Cart", "import"],
    ["src/price.ts#withTax", "import"],
    ["src/cart.ts#Cart.total", "import"],
    ["other/helper.ts#onlyHere", "name"],
    ["src/checkout.ts#local", "file"],
  ]);
  expect(defs.find((d) => d.name === "withTax")!.sig).toBe("export function withTax(n: number): number {");
});

test("range reads carry uses, minus definitions already seen", async () => {
  const { root, ctx } = project();
  const tool = makeReadFileRangeTool({ outline: true, symbols: true, definitions: true });
  const r = (await tool.run({ path: "src/checkout.ts", start_line: 4, end_line: 9 }, ctx)) as { uses?: string[] };
  expect(r.uses).toContain("src/price.ts#withTax L3-5: export function withTax(n: number): number {");
  expect(r.uses).toContain("other/helper.ts#onlyHere L1-3 (name match only): export function onlyHere(x: number): number {");
  const seen: SeenReads = new Map();
  const price = join(root, "src", "price.ts");
  rememberSeen(seen, price, hashFileSync(price)!, 1, 5);
  const again = (await tool.run({ path: "src/checkout.ts", start_line: 4, end_line: 9 }, { ...ctx, seen })) as { uses?: string[] };
  expect(again.uses!.some((u) => u.startsWith("src/price.ts"))).toBe(false);
  const off = makeReadFileRangeTool({ outline: true, symbols: true });
  expect(((await off.run({ path: "src/checkout.ts", start_line: 4, end_line: 9 }, ctx)) as { uses?: string[] }).uses).toBeUndefined();
});

test("definitions is off by default and switches on on its own", () => {
  const off = codeGraphRegistry(effectiveCodeGraph(undefined, undefined));
  expect(off.tools.get("read_file")!.description).not.toContain("under uses");
  const cg = effectiveCodeGraph({ definitions: true }, undefined);
  expect(cg.definitions).toBe(true);
  expect(codeGraphRegistry(cg).tools.get("read_file")!.description).toContain("under uses");
  expect("definitions" in effectiveCodeGraph({ tools: false, definitions: true }, undefined)).toBe(false);
});
