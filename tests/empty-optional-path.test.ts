import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkListDirPath, listDirInputSchema } from "../src/tools/list_dir.ts";
import { searchCorpusInputSchema, searchCorpusTool } from "../src/tools/search_corpus.ts";

const root = mkdtempSync(join(tmpdir(), "empty-path-"));
mkdirSync(join(root, "files"), { recursive: true });
writeFileSync(join(root, "files", "hooli_Q4_2025.txt"), "vendor: hooli\ntotal: 4242\n");
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("an empty optional path means the project root", () => {
  test("search_corpus accepts path \"\" and searches from the root", () => {
    const args = { pattern: "hooli", path: "", caseSensitive: false, regex: false, maxMatches: 50 };
    expect(searchCorpusInputSchema.safeParse(args).success).toBe(true);
    expect(JSON.stringify(searchCorpusTool.validate!(args, root))).not.toContain("path");
    const out = searchCorpusTool.run(args, { projectRoot: root } as never) as { matches: { path: string }[] };
    expect(out.matches.map((m) => m.path)).toEqual(["files/hooli_Q4_2025.txt"]);
  });
  test("list_dir accepts path \"\" as the root", () => {
    expect(listDirInputSchema.safeParse({ path: "" }).success).toBe(true);
    const r = checkListDirPath({ path: "" }, root);
    expect("reason" in r ? r.reason : undefined).toBeUndefined();
  });
});
