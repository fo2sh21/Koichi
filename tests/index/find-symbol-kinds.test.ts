import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeIndexServices, indexServiceFor } from "../../src/index/services.ts";
import { findSymbolView } from "../../src/index/views.ts";

const base = mkdtempSync(join(tmpdir(), "lma-kinds-"));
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

test("an unknown kind is named, the real kinds are listed, and every kind is searched", async () => {
  const text = await findSymbolView(svc, "alpha", "func");
  expect(text).toStartWith('kind "func" is not in this index (kinds: constant, function); searched every kind\na.ts#alpha  function  L1-3');
  expect(await findSymbolView(svc, "zebra", "func")).toEndWith('no symbol matches "zebra"');
  expect(await findSymbolView(svc, "alpha", "constant")).toBe('no symbol matches "alpha" with kind constant');
  expect(await findSymbolView(svc, "alpha", "function")).toStartWith("a.ts#alpha");
});
