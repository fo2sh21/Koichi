import { describe, expect, test } from "bun:test";
import type { TranscriptItem } from "../src/core/transcript.ts";
import { buildSourcePool, sourceCheck, type SourceEvent } from "../src/context/source-check.ts";

const relativeItems: TranscriptItem[] = [
  { kind: "user_text", text: "Inspect src/gateway/classify.ts." },
  {
    kind: "tool_result",
    toolCallId: "c1",
    ok: true,
    content: "Read src/gateway/classify.ts: export function classify() {}",
  },
];

const windowsEvent: SourceEvent = {
  kind: "tool.result",
  payload: JSON.stringify({ output: { path: String.raw`C:\Users\dev\repo\src\x.ts` } }),
};

describe("sourceCheck path suffix matching", () => {
  test("drops a claim with an invented leading directory", () => {
    const pool = buildSourcePool([], relativeItems);
    const summary = "- Added `other/gateway/classify.ts` to bypass classification.";
    const { text, dropped } = sourceCheck(summary, pool);
    expect(dropped.map((d) => [d.kind, d.claim])).toEqual([["path", "other/gateway/classify.ts"]]);
    expect(text).not.toContain("other/gateway/classify.ts");
  });

  test("passes the exact logged path", () => {
    const pool = buildSourcePool([], relativeItems);
    expect(sourceCheck("- Edited src/gateway/classify.ts.", pool).dropped).toEqual([]);
  });

  test("passes shorter path suffixes", () => {
    const pool = buildSourcePool([], relativeItems);
    expect(sourceCheck("- Edited gateway/classify.ts.", pool).dropped).toEqual([]);
    expect(sourceCheck("- Edited `classify.ts`.", pool).dropped).toEqual([]);
  });

  test("passes a repo-relative claim shortened from an absolute Windows log path", () => {
    const pool = buildSourcePool([windowsEvent], []);
    expect(sourceCheck("- Edited src/x.ts.", pool).dropped).toEqual([]);
  });

  test("passes a backslash claim when the slash-normalized path was logged", () => {
    const pool = buildSourcePool([], relativeItems);
    expect(sourceCheck(String.raw`- Edited src\gateway\classify.ts.`, pool).dropped).toEqual([]);
  });
});
