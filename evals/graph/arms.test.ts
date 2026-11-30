import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deepMerge, loadArms, withTempConfig } from "./arms.ts";

test("deepMerge merges objects and replaces scalars and arrays", () => {
  const base = { a: { x: 1, y: 2 }, arr: [1], s: "a", n: 1 };
  const out = deepMerge(base, { a: { y: 3 }, arr: [2, 3], s: "b" }) as Record<string, unknown>;
  expect(out).toEqual({ a: { x: 1, y: 3 }, arr: [2, 3], s: "b", n: 1 });
  expect(base).toEqual({ a: { x: 1, y: 2 }, arr: [1], s: "a", n: 1 });
  expect(deepMerge({ a: 1 }, "x")).toBe("x");
  expect(deepMerge([1], [2])).toEqual([2]);
});

test("loadArms reads the baseline arm", () => {
  const arms = loadArms(import.meta.dir);
  expect(arms.length).toBeGreaterThan(0);
  expect(arms[0]).toEqual({ id: "baseline", label: "read_file + search only", config: { codeGraph: { enabled: false }, codeMode: { enabled: false } } });
});

test("withTempConfig merges over the source and deletes the temp dir even on throw", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cfg-src-"));
  const src = join(dir, "config.json");
  writeFileSync(src, JSON.stringify({ codeGraph: { enabled: true, extra: 1 }, keep: "yes" }));
  let seen = "";
  await withTempConfig({ codeGraph: { enabled: false } }, async (tmp) => {
    seen = tmp;
    const merged = JSON.parse((await Bun.file(tmp).text()) as string) as Record<string, unknown>;
    expect(merged).toEqual({ codeGraph: { enabled: false, extra: 1 }, keep: "yes" });
    expect(tmp.endsWith("config.json")).toBe(true);
  }, src);
  expect(existsSync(seen)).toBe(false);
  expect(existsSync(dir)).toBe(true);
  let tmpPath = "";
  await expect(withTempConfig({}, async (tmp) => {
    tmpPath = tmp;
    throw new Error("spawn blew up");
  }, src)).rejects.toThrow("spawn blew up");
  expect(existsSync(tmpPath)).toBe(false);
});

test("withTempConfig works when the source file is missing", async () => {
  const missing = join(mkdtempSync(join(tmpdir(), "cfg-miss-")), "nope.json");
  await withTempConfig({ a: 1 }, async (tmp) => {
    expect(JSON.parse((await Bun.file(tmp).text()) as string)).toEqual({ a: 1 });
  }, missing);
});

test("the m4a arm turns the graph on with LSP and code mode off", () => {
  const m4a = loadArms(import.meta.dir).find((a) => a.id === "m4a");
  expect(m4a?.config).toEqual({ codeGraph: { enabled: true, lsp: { enabled: false } }, codeMode: { enabled: false } });
});
