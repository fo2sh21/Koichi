import { describe, expect, test } from "bun:test";
import { StreamScrubber, scrubStringWithFlag } from "../src/core/scrub.ts";

function streamSplit(text: string, at: number): string {
  const sc = new StreamScrubber();
  return sc.push(text.slice(0, at)) + sc.push(text.slice(at)) + sc.flush();
}

describe("streamed cut advances only past the straddling span", () => {
  test("a second streaming key after a straddling key is still redacted", () => {
    const first = ["sk-", "proj-", "AbCdEfGh12".repeat(10)].join("");
    const second = ["sk-", "proj-", "ZyXwVu98".repeat(4)].join("");
    const text = `${first} ${second} end`;
    const ref = scrubStringWithFlag(text).out;
    expect(ref).not.toContain("ZyXwVu98");
    for (let split = 9; split < second.length; split += 5) {
      const out = streamSplit(text, text.indexOf(second) + split);
      expect(out).not.toContain("AbCdEfGh12");
      expect(out).not.toContain("ZyXwVu98");
      expect(out).toBe(ref);
    }
  });

  test("a streaming ghp key after a straddling JSON value is still redacted", () => {
    const first = `{"api_key":"${"AbCdEfGh12".repeat(20)}"}`;
    const second = ["gh", "p_", "ZyXwVu98".repeat(4)].join("");
    const text = `${first} and ${second} end`;
    for (let split = 9; split < second.length; split += 5) {
      const out = streamSplit(text, text.indexOf(second) + split);
      expect(out).not.toContain("AbCdEfGh12");
      expect(out).not.toContain("ZyXwVu98");
    }
  });

  test("a span ending at buffer end pulls cut back to its start", () => {
    const first = ["sk-", "proj-", "ZyXwVu98".repeat(20)].join("");
    const sc = new StreamScrubber();
    const o1 = sc.push(first);
    expect(o1).not.toContain("ZyXwVu98");
    const out = o1 + sc.push("MORE_TEXT tail") + sc.flush();
    expect(out).toBe("[REDACTED:VALUE] tail");
  });

  test("clean text with multiple chunks stays unchanged", () => {
    const clean = "hello world ".repeat(30) + "done";
    expect(streamSplit(clean, 180)).toBe(clean);
  });
});
