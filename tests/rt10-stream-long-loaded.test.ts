import { describe, expect, test } from "bun:test";
import { StreamScrubber, registerLoadedSecret, scrubStringLarge, scrubStringWithFlag } from "../src/core/scrub.ts";

const BEGIN = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
const END = ["-----END ", "RSA PRIVATE KEY-----"].join("");
const LINE = "QUJD".repeat(16);

function stream(text: string, size: number): string {
  const sc = new StreamScrubber();
  let out = "";
  for (let i = 0; i < text.length; i += size) out += sc.push(text.slice(i, i + size));
  return out + sc.flush();
}

const keyBodies = [LINE.repeat(300), LINE.repeat(2000), `${LINE}\n`.repeat(500).trim(), `${LINE}\n`.repeat(3000) + "shortEnd"];
const fixtures: Array<[string, string]> = [
  ...keyBodies.map((b): [string, string] => [`k ${BEGIN}\n${b}\n${END} after`, "k [REDACTED:VALUE] after"]),
  [`{"api_keys":["${"x".repeat(66_000)}"]} after`, '{"api_keys":[REDACTED]} after'],
  [`{"api_key":{"x":"${"y".repeat(66_000)}"}} after`, '{"api_key":[REDACTED]} after'],
  ['{"api_key":["short"]} after', '{"api_key":["[REDACTED]"]} after'],
  [`${BEGIN}\nordinary prose\nstays here`, "[REDACTED:VALUE]\nordinary prose\nstays here"],
];

function checkFixtures(): void {
  for (const [text, expected] of fixtures) {
    for (const size of [37, 1000, text.length]) expect(stream(text, size)).toBe(expected);
  }
}

describe("a long loaded secret does not weaken the other checks", () => {
  test("whole text covers private keys of any length", () => {
    for (const b of keyBodies) {
      const text = `k ${BEGIN}\n${b}\n${END} after`;
      expect(scrubStringWithFlag(text).out).toBe("k [REDACTED:VALUE] after");
      expect(scrubStringLarge(text)).toBe("k [REDACTED:VALUE] after");
      expect(scrubStringWithFlag(`k ${BEGIN}\n${b}`).out).toBe("k [REDACTED:VALUE]");
    }
  });

  test("many unfinished keys scan in linear time", () => {
    const text = `${BEGIN}\n${LINE}\n${LINE}! `.repeat(5000);
    const t0 = performance.now();
    const out = scrubStringLarge(text);
    expect(out).not.toContain(LINE);
    expect(performance.now() - t0).toBeLessThan(3000);
  });

  test("streamed results are the same before and after a long secret loads", () => {
    checkFixtures();
    const inner = `{"api_key":"${"Zq7".repeat(400)}"} ${BEGIN} plain words `;
    const secret = `LONGHEAD_${"Lw4".repeat(1300)}${inner}LONGTAIL_9981`;
    registerLoadedSecret(secret);
    checkFixtures();
    for (const size of [64, 999, 20_000]) {
      const pad = "words and more words ".repeat(6000);
      const out = stream(`${pad}${secret} then ${pad}`, size);
      expect(out).toBe(`${pad}[REDACTED:VALUE] then ${pad}`);
    }
  });

  test("a short secret holding a key header leaves no tail behind", () => {
    const secret = `Hd8x_start ${BEGIN} plain words TailPart_77`;
    registerLoadedSecret(secret);
    const key = `${BEGIN}\n${LINE}\n${LINE}\n${END}`;
    for (const size of [13, 400, 5000]) {
      for (const pad of ["ab ", "words here ".repeat(9000)]) {
        const text = `${pad}${secret} then ${key} after ${pad}`;
        expect(stream(text, size)).toBe(`${pad}[REDACTED:VALUE] then [REDACTED:VALUE] after ${pad}`);
      }
    }
  });

  test("small pushes stay fast with a long secret loaded", () => {
    registerLoadedSecret("Rk5_".repeat(1300));
    const text = " ".repeat(512 * 1024);
    const t0 = performance.now();
    expect(stream(text, 64)).toBe(text);
    expect(performance.now() - t0).toBeLessThan(3000);
  });
});
