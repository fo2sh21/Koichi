import { expect, test } from "bun:test";
import { buildSourcePool, sourceCheck } from "../src/context/source-check.ts";

test("sourceCheck rejects a claimed path extended by a slash subpath", () => {
  const pool = buildSourcePool([], [{ kind: "tool_result", toolCallId: "c1", ok: true, content: "path is src/a.ts/extra.js" }]);
  const out = sourceCheck("- Edited `src/a.ts`.", pool);
  expect(out.dropped.map((d) => [d.kind, d.claim])).toEqual([["path", "src/a.ts"]]);
});
