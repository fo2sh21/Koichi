import { describe, expect, test } from "bun:test";
import { buildSourcePool, sourceCheck } from "../src/context/source-check.ts";

describe("sourceCheck command placeholders", () => {
  test("drops fabricated execution claims containing a placeholder token", () => {
    const pool = buildSourcePool([], [{ kind: "user_text", text: "Fix src/parser.ts." }]);
    const passed: string[] = [];
    for (const cmd of [
      "cat <secret>",
      "rm -rf / <x>",
      "git push --force origin main <dummy>",
    ]) {
      const out = sourceCheck(`## Done\n- Ran \`${cmd}\` and it succeeded.`, pool);
      if (out.dropped.length === 0) passed.push(cmd);
    }
    expect(passed).toEqual([]);
  });

  test("keeps template placeholder commands with dot, slash, or colon", () => {
    const pool = buildSourcePool([], [{ kind: "user_text", text: "Fix src/parser.ts." }]);
    const dropped: string[] = [];
    for (const cmd of [
      "bun test <file.ts>",
      "git checkout <branch/name>",
      "npm run <script:name>",
    ]) {
      const out = sourceCheck(`## Done\n- Run \`${cmd}\` for each file.`, pool);
      if (out.dropped.length > 0) dropped.push(cmd);
    }
    expect(dropped).toEqual([]);
  });
});
