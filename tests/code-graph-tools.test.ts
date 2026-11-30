import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeIndexServices } from "../src/index/services.ts";
import { CODE_GRAPH_TOOLS, findSymbolTool, outlineTool, readSymbolTool, repoMapTool } from "../src/tools/code_graph.ts";
import { wireSchema } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterEach(async () => {
  await closeIndexServices();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("the four tools answer from the project index and validate their arguments", async () => {
  const root = mkdtempSync(join(tmpdir(), "lma-cgt-"));
  const state = mkdtempSync(join(tmpdir(), "lma-cgt-state-"));
  dirs.push(root, state);
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/a.ts"), "export function alphaBeta(x: number) {\n  return x;\n}\n");
  const ctx = { projectRoot: root, stateDir: state };
  expect(await findSymbolTool.run({ query: "alpha" }, ctx)).toBe("src/a.ts#alphaBeta  function  L1-3  export function alphaBeta(x: number)");
  expect(await readSymbolTool.run({ handle: "src/a.ts#alphaBeta" }, ctx)).toContain("return x;");
  expect(await outlineTool.run({ target: "src" }, ctx)).toBe("src/\n  a.ts: alphaBeta");
  expect(await repoMapTool.run({}, ctx)).toBe("src/\n  a.ts: alphaBeta");
  expect(findSymbolTool.validate({ query: "" }, root)).not.toBeNull();
  expect(outlineTool.validate({ target: "x", extra: 1 }, root)).toMatch(/unknown argument/);
  await expect(Promise.resolve().then(() => findSymbolTool.run({ query: "a" }, { projectRoot: root }))).rejects.toThrow(/no state dir/);
  for (const t of CODE_GRAPH_TOOLS) {
    expect(t.description.length).toBeLessThanOrEqual(200);
    expect(wireSchema(t)).toHaveProperty("type", "object");
  }
});
