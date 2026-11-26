import { describe, expect, test } from "bun:test";
import { createLineDecoder, extractOversizeId } from "../src/protocol/framing.ts";

function oversizeIdFor(line: string): string | number | null | undefined {
  let captured: string | number | null | undefined;
  let seen = false;
  const decoder = createLineDecoder({
    maxLineBytes: 100,
    onOversizeLine: (head) => {
      captured = extractOversizeId(head);
      seen = true;
    },
  });
  const out = decoder.push(line);
  expect(seen).toBe(true);
  expect(out.some((d) => !d.ok && d.error.code === "line_too_long")).toBe(true);
  return captured;
}

describe("rg-2: oversize error id attribution (5 MiB cap fix bypass)", () => {
  test("id past the head is not guessed", () => {
    const pad = "p".repeat(600);
    const line = `{"jsonrpc":"2.0","method":"m","params":{"pad":"${pad}"},"id":42}\n`;
    expect(oversizeIdFor(line)).toBeUndefined();
  });

  test("an nested id must not win over the real id", () => {
    const pad = "q".repeat(300);
    const line = `{"jsonrpc":"2.0","method":"m","params":{"meta":{"id":999},"pad":"${pad}"},"id":7}\n`;
    expect(oversizeIdFor(line)).toBe(7);
  });

  test("string id at top level", () => {
    expect(oversizeIdFor(`{"jsonrpc":"2.0","id":"a\\"b","method":"m","params":{"x":"${"z".repeat(200)}"}}\n`)).toBe('a"b');
  });
});
