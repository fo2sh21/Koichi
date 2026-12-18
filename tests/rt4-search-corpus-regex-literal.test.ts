import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchCorpusTool } from "../src/tools/search_corpus.ts";

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function root(): string {
  const r = mkdtempSync(join(tmpdir(), "lane-c-sc-"));
  dirs.push(r);
  mkdirSync(join(r, "tests", "permissions"), { recursive: true });
  writeFileSync(join(r, "tests", "permissions", "categories.test.ts"), 'test("process_spawn splits on readOnly", () => {});\n');
  return r;
}

// c6e39b5722423d2a-t1-fold-0 events 5444..5481: these exact args, 5x, {"matches":[]}, then repeated_call.
const args = { glob: "tests/permissions/**", pattern: "finalClassification|readOnly" };

test("a regex-looking pattern without regex:true either matches or tells the model why it found nothing", () => {
  const out = searchCorpusTool.run(args, { projectRoot: root() } as never) as Record<string, unknown> & { matches: unknown[] };
  const explained = out.matches.length > 0 || Object.keys(out).some((k) => /note|hint|warning/i.test(k));
  expect({ matches: out.matches.length, keys: Object.keys(out), explained }).toMatchObject({ explained: true });
});

test("the model-facing schema says regex defaults to a literal search", () => {
  const schema = JSON.stringify((searchCorpusTool.inputSchema as { toJSONSchema?: () => unknown }).toJSONSchema?.() ?? {});
  const text = `${searchCorpusTool.description} ${schema}`;
  expect(text).toMatch(/literal by default|regex: ?true|set regex|defaults? to (a )?literal/i);
});

test("a plain literal search with no matches does not emit a regex hint", () => {
  const out = searchCorpusTool.run({ glob: "tests/permissions/**", pattern: "doesNotExistAtAll" }, { projectRoot: root() } as never) as Record<string, unknown>;
  expect(out.note).toBeUndefined();
});
