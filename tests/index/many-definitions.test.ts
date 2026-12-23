import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { manyDefinitionsView } from "../../src/index/many-definitions.ts";
import { usagesOf } from "../../src/index/relations.ts";
import { closeIndexServices, indexServiceFor } from "../../src/index/services.ts";
import type { ToolContext } from "../../src/tools/contracts.ts";
import { searchCorpusSymbolsTool } from "../../src/tools/search-corpus-symbols.ts";

const base = mkdtempSync(join(tmpdir(), "lma-many-"));
const root = join(base, "proj");
const stateDir = join(base, "state");
mkdirSync(join(root, "alt"), { recursive: true });
mkdirSync(stateDir);
const put = (rel: string, text: string) => writeFileSync(join(root, rel), text);
for (let i = 0; i < 8; i++) put(`m${i}.ts`, "export function start(): number {\n  return 1;\n}\n");
put("alt/m0.ts", "export function start(): number {\n  return 2;\n}\n");
for (const u of ["u1", "u2"]) put(`${u}.ts`, 'import { start } from "./m5";\nexport const x = start();\nstart();;\n');
put("solo.ts", 'import { start } from "./m7";\nexport const y = start();\n');
put("vague.ts", 'import { start } from "./m0";\nexport const z = start();\n');
const svc = indexServiceFor(root, stateDir, { watch: false });

afterAll(async () => {
  await closeIndexServices();
  rmSync(base, { recursive: true, force: true });
});

test("a name with many definitions is grouped by the definition each file imports", async () => {
  await svc.refresh();
  expect(await usagesOf(svc, "start")).toBeNull();
  const lines = (await manyDefinitionsView(svc, "start"))!.split("\n");
  expect(lines[0]).toStartWith("start: 9 definitions in 9 files");
  expect(lines[1]).toBe("def m5.ts#start L1-3: used in u1.ts L2,3; u2.ts L2,3");
  expect(lines[2]).toBe("def m7.ts#start L1-3: used in solo.ts L2");
  expect(lines[3]).toEndWith("no importing file found");
  expect(lines.at(-2)).toBe("(+3 more defining files)");
  expect(lines.at(-1)).toBe("1 more file uses the name, but which definition is unclear");
  expect(await manyDefinitionsView(svc, "x")).toBeNull();
});

test("a search inside one file puts the definition that file imports first", async () => {
  const ctx = { projectRoot: root, stateDir } as ToolContext;
  const hit = (await searchCorpusSymbolsTool.run({ pattern: "start", path: "solo.ts" }, ctx)) as { usages?: string };
  expect(hit.usages?.split("\n")[1]).toStartWith("def m7.ts#start");
  const all = (await searchCorpusSymbolsTool.run({ pattern: "start" }, ctx)) as { usages?: string };
  expect(all.usages?.split("\n")[1]).toStartWith("def m5.ts#start");
});
