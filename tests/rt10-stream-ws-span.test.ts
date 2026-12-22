import { describe, expect, test } from "bun:test";
import { StreamScrubber } from "../src/core/scrub.ts";

function streamBySize(text: string, size: number): string {
  const sc = new StreamScrubber();
  let out = "";
  for (let i = 0; i < text.length; i += size) out += sc.push(text.slice(i, i + size));
  return out + sc.flush();
}

describe("JSON field spans carry key context start across the cut", () => {
  test("key plus long whitespace plus complete value in one chunk is redacted", () => {
    const secret = ["Zq8", "wLm2", "Rt5xK"].join("");
    for (const key of ["password", "api_key", "secret"]) {
      for (const ws of [" ".repeat(300), "\t".repeat(5000)]) {
        for (const val of [`"${secret}"`, `["${secret}","b"]`, `{"a":"${secret}"}`, `"a\\"${secret}"`]) {
          const text = `x {"${key}":${ws}${val}, "z": 1} tail`;
          for (const size of [1000, 9000]) {
            const out = streamBySize(text, size);
            expect(out).not.toContain(secret);
          }
        }
      }
    }
  });

  test("cut falling inside the key name still redacts its value", () => {
    const secret = ["AbCd", "EfGh", "1234"].join("");
    const text = `{"api_key":"${secret}"} and ${"w".repeat(140)}`;
    const out = streamBySize(text, 133);
    expect(out).not.toContain(secret);
    expect(out).toBe(`{"api_key":"[REDACTED]"} and ${"w".repeat(140)}`);
  });

  test("harmless token label after long whitespace stays unchanged", () => {
    const text = `x {"token":${" ".repeat(300)}"count", "z": 1} tail`;
    expect(streamBySize(text, 1000)).toBe(text);
    expect(streamBySize(text, 64)).toBe(text);
  });
});
