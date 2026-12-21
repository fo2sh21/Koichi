import { describe, expect, test } from "bun:test";
import { buildSourcePool, sourceCheck } from "../src/context/source-check.ts";

describe("sourceCheck path roots", () => {
  test("drops invented absolute root prefixes against a relative pool path", () => {
    const relPool = buildSourcePool([], [
      { kind: "user_text", text: "Inspect src/gateway/classify.ts." },
      { kind: "tool_result", toolCallId: "c1", ok: true, content: "Read src/gateway/classify.ts" },
    ]);
    const passed: string[] = [];
    for (const fake of ["/src/gateway/classify.ts", "~/src/gateway/classify.ts", "C:\\src\\gateway\\classify.ts"]) {
      const out = sourceCheck(`- Edited \`${fake}\`.`, relPool);
      if (out.dropped.length === 0) passed.push(fake);
    }
    expect(passed).toEqual([]);
  });

  test("drops wrong drive or root claims against an absolute pool path", () => {
    const absPool = buildSourcePool(
      [{ kind: "tool.result", payload: JSON.stringify({ output: { path: String.raw`D:\proj\src\x.ts` } }) }],
      [],
    );
    const passed: string[] = [];
    for (const wrongRoot of [String.raw`C:\proj\src\x.ts`, "~/proj/src/x.ts", "/proj/src/x.ts"]) {
      const out = sourceCheck(`- Edited \`${wrongRoot}\`.`, absPool);
      if (out.dropped.length === 0) passed.push(wrongRoot);
    }
    expect(passed).toEqual([]);
  });

  test("drops a relative claim matching a deeper unrelated pool path", () => {
    const pool = buildSourcePool([], [
      { kind: "tool_result", toolCallId: "c1", ok: true, content: "Read vendor/other/src/a.ts" },
    ]);
    const out = sourceCheck("- Edited `src/a.ts`.", pool);
    expect(out.dropped.map((d) => [d.kind, d.claim])).toEqual([["path", "src/a.ts"]]);
  });
});
