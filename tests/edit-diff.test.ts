import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EDIT_DIFF_MAX_CHARS, editDiff } from "../src/tools/edit-diff.ts";
import { editFileTool, type EditFileOutput } from "../src/tools/edit_file.ts";
import { reviewerRun } from "./reviewer-run-fixture.ts";

let root: string;
beforeAll(() => { root = mkdtempSync(join(tmpdir(), "lma-edit-diff-")); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`);
const edit = (content: string, args: Record<string, unknown>) => {
  writeFileSync(join(root, "a.txt"), content);
  return editFileTool.run({ path: "a.txt", ...args }, { projectRoot: root }) as Promise<EditFileOutput>;
};

describe("edit_file shows what it changed", () => {
  test("returns the changed lines with their position and context", async () => {
    const out = await edit(`${lines(20).join("\n")}\n`, { old_string: "line 10\n", new_string: "ten\nand a half\n" });
    expect(out.diff).toBe(
      ["@@ -7,7 +7,8 @@", " line 7", " line 8", " line 9", "-line 10", "+ten", "+and a half", " line 11", " line 12", " line 13"].join("\n"),
    );
  });

  test("a replace_all far apart gives one hunk per place", async () => {
    const src = lines(60);
    src[4] = src[49] = "same";
    const out = await edit(src.join("\n"), { old_string: "same", new_string: "new", replace_all: true });
    expect(out.diff!.match(/^@@ /gm)).toHaveLength(2);
  });

  test("shows the line as written when the match ignored trailing spaces", async () => {
    const out = await edit("a  \r\nb\r\n", { old_string: "a\nb\n", new_string: "a\nc\n" });
    expect(out.matchStage).toBe(2);
    expect(out.diff).toContain("+c");
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("a\r\nc\r\n");
  });

  test("the model gets the diff in the next request", async () => {
    const f = reviewerRun();
    try {
      writeFileSync(join(f.root, "b.txt"), "one\ntwo\n");
      await f.run("seen", [[{ name: "read_file", args: { path: "b.txt" } }], [{ name: "edit_file", args: { path: "b.txt", old_string: "two", new_string: "three" } }]], []);
      expect(f.agentBodies.at(-1)).toContain("+three");
    } finally {
      f.close();
    }
  });
});

describe("editDiff limits", () => {
  test("cuts a large diff at a line end and says so", () => {
    const d = editDiff("", lines(2000).join("\n"))!;
    expect(d.length).toBeLessThanOrEqual(EDIT_DIFF_MAX_CHARS);
    expect(d).toMatch(/\n\+line \d+\n\[diff cut here; use read_file to see the rest\]$/);
  });

  test("cuts inside a single very long line", () => {
    const d = editDiff("x".repeat(50_000), "y".repeat(50_000))!;
    expect(d.length).toBeLessThanOrEqual(EDIT_DIFF_MAX_CHARS);
    expect(d).toContain("-xxx");
  });

  test("shows nothing for a file that holds a secret, before or after", () => {
    const edge = (word: string) => ["-----", word, " RSA PRIVATE", " KEY-----"].join("");
    const key = `${edge("BEGIN")}\n${lines(12).map(() => "A".repeat(64)).join("\n")}\n${edge("END")}\n`;
    expect(editDiff(`${key}a\n`, `${key}b\n`)).toBeUndefined();
    expect(editDiff("a\n", key)).toBeUndefined();
  });

  test("shows nothing when only line endings changed", () => {
    expect(editDiff("a\r\nb\r\n", "a\nb\n")).toBeUndefined();
  });
});
