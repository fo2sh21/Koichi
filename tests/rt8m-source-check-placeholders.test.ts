import { describe, expect, test } from "bun:test";
import { buildSourcePool, sourceCheck } from "../src/context/source-check.ts";

const pool = buildSourcePool([], [{ kind: "user_text", text: "Fix src/parser.ts." }]);

describe("sourceCheck placeholder claims and Done/Failed sections", () => {
  test("drops placeholder commands under Done without a template lead-in", () => {
    const cases = [
      "## Done\n- Used `git push --force origin main <x>`.",
      "## Done\n- Applied `git apply <patch>`.",
      "## Done\n- Did `bun test <file>`.",
      "## Done\n- `rm -rf / <x>`",
    ];
    const passed: string[] = [];
    for (const c of cases) {
      if (sourceCheck(c, pool).dropped.length === 0) passed.push(c);
    }
    expect(passed).toEqual([]);
  });

  test("treats lines under Failed attempts as claims", () => {
    const out = sourceCheck("## Failed attempts\n- Used `git push origin main <branch>`.", pool);
    expect(out.dropped.map((d) => d.kind)).toEqual(["command"]);
  });

  test("allows placeholder commands under Next or after an explicit template lead-in", () => {
    const allowed = [
      "## Next\n- Run `bun test <file>`.",
      "## Done\n- Run `bun test <path>` for each file.",
      "## Done\n- Example: `git checkout <branch>`.",
      "## Done\n- e.g. `npm run <script>`.",
      "## Failed attempts\n- Template: `git apply <patch>`.",
    ];
    const dropped: string[] = [];
    for (const c of allowed) {
      const out = sourceCheck(c, pool);
      if (out.dropped.length > 0) dropped.push(c);
    }
    expect(dropped).toEqual([]);
  });

  test("still checks real redirection commands", () => {
    expect(sourceCheck("## Done\n- Ran `cat < secret.txt > /tmp/out` and it succeeded.", pool).dropped.map((d) => d.claim)).toEqual([
      "cat < secret.txt > /tmp/out",
    ]);
    expect(sourceCheck("## Done\n- Run `cat <in.txt >out.txt`.", pool).dropped.map((d) => d.claim)).toEqual([
      "cat <in.txt >out.txt",
    ]);
  });

  test("drops a matching command when the run log contains it", () => {
    const logged = buildSourcePool([{ kind: "tool.result", payload: JSON.stringify({ command: "bun test <file>" }) }], []);
    expect(sourceCheck("## Done\n- Ran `bun test <file>`.", logged).dropped).toEqual([]);
  });
});
