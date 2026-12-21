import { describe, expect, test } from "bun:test";
import { buildSourcePool, sourceCheck } from "../src/context/source-check.ts";

describe("sourceCheck absolute claims drop only the root prefix", () => {
  test("an invented leading directory after /, ~/, or a drive is dropped", () => {
    const pool = buildSourcePool([], [
      { kind: "user_text", text: "Inspect src/gateway/classify.ts." },
      { kind: "tool_result", toolCallId: "c1", ok: true, content: "Read src/gateway/classify.ts" },
    ]);
    for (const fake of ["/other/gateway/classify.ts", "~/other/gateway/classify.ts", "C:\\other\\gateway\\classify.ts"]) {
      const out = sourceCheck(`- Edited \`${fake}\`.`, pool);
      expect(out.dropped.map((d) => [d.kind, d.claim])).toEqual([["path", fake]]);
    }
  });

  test("a real absolute claim still matches a logged absolute path", () => {
    const pool = buildSourcePool([{ kind: "tool.result", payload: JSON.stringify({ output: { path: String.raw`D:\proj\src\x.ts` } }) }], []);
    expect(sourceCheck("- Edited D:/proj/src/x.ts.", pool).dropped).toEqual([]);
  });
});
