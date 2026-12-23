import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cachedFileGraph, cachedRank } from "../../src/index/graph-cache.ts";
import { closeIndexServices, indexServiceFor } from "../../src/index/services.ts";

const base = mkdtempSync(join(tmpdir(), "lma-gcache-"));
const root = join(base, "proj");
mkdirSync(root);
mkdirSync(join(base, "state"));
writeFileSync(join(root, "a.ts"), "export function alpha(): number {\n  return 1;\n}\nexport const LIMIT = 3;\n");
writeFileSync(join(root, "b.ts"), 'import { alpha } from "./a";\nexport function beta(): number {\n  return alpha();\n}\n');
const svc = indexServiceFor(root, join(base, "state"), { watch: false });

afterAll(async () => {
  await closeIndexServices();
  rmSync(base, { recursive: true, force: true });
});

test("the graph and rank are kept between calls and rebuilt after an index change", async () => {
  await svc.refresh();
  const g = cachedFileGraph(svc);
  const r = cachedRank(svc);
  expect(cachedFileGraph(svc)).toBe(g);
  expect(cachedRank(svc)).toBe(r);
  await svc.verify(["a.ts", "b.ts"]);
  expect(cachedFileGraph(svc)).toBe(g);
  writeFileSync(join(root, "c.ts"), 'import { alpha } from "./a";\nalpha();\n');
  await svc.onWrite([join(root, "c.ts")]);
  const next = cachedFileGraph(svc);
  expect(next).not.toBe(g);
  expect(next.ids.length).toBe(3);
  expect(cachedRank(svc).size).toBe(3);
});
