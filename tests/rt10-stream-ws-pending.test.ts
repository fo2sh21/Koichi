import { describe, expect, test } from "bun:test";
import { StreamScrubber } from "../src/core/scrub.ts";

function streamAll(text: string, parts: string[]): string {
  const sc = new StreamScrubber();
  let out = "";
  for (const part of parts) out += sc.push(part);
  return out + sc.flush();
}

function streamBySize(text: string, size: number): string {
  const sc = new StreamScrubber();
  let out = "";
  for (let i = 0; i < text.length; i += size) out += sc.push(text.slice(i, i + size));
  return out + sc.flush();
}

function streamEverySplit(text: string): string[] {
  const outputs: string[] = [];
  for (let p = 1; p < text.length; p++) {
    outputs.push(streamAll(text, [text.slice(0, p), text.slice(p)]));
  }
  return outputs;
}

function measureWhitespace(totalChars: number, chunkSize: number): number {
  const text = " ".repeat(totalChars);
  let best = Number.POSITIVE_INFINITY;
  for (let run = 0; run < 3; run++) {
    const sc = new StreamScrubber();
    const start = performance.now();
    let emitted = 0;
    for (let i = 0; i < text.length; i += chunkSize) {
      emitted += sc.push(text.slice(i, i + chunkSize)).length;
    }
    emitted += sc.flush().length;
    expect(emitted).toBe(totalChars);
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

describe("streamed secret field with only whitespace after its colon", () => {
  test("secret values after long whitespace are redacted across chunk boundaries", () => {
    const spaces = " ".repeat(300);
    const secret = "StreamSecretValue_1234567890";
    const cases: Array<[string, string, string]> = [
      [`{"api_key":${spaces}"${secret}"}`, `{"api_key":${spaces}"[REDACTED]"}`, secret],
      [
        `{"api_keys":${spaces}["${secret}","OtherStreamSecret_987654321"]}`,
        `{"api_keys":${spaces}["[REDACTED]","[REDACTED]"]}`,
        secret,
      ],
      [
        `{"api_key":${spaces}{"k":"${secret}"}}`,
        `{"api_key":${spaces}{"k":"[REDACTED]"}}`,
        secret,
      ],
    ];
    for (const [input, expected, hidden] of cases) {
      for (const size of [1, 7, 64, 150]) {
        const out = streamBySize(input, size);
        expect(out).toBe(expected);
        expect(out).not.toContain(hidden);
      }
    }
  });

  test("harmless token labels and primitive values stay unchanged", () => {
    const spaces = "\t".repeat(200);
    for (const input of [
      `{"token":${spaces}"count"}`,
      `{"token":${spaces}"total"}`,
      `{"api_key":${spaces}12345}`,
      `{"api_key":${spaces}null}`,
    ]) {
      expect(streamBySize(input, 13)).toBe(input);
    }
  });

  test("whitespace-only pending values stay byte-identical", () => {
    const input = '{"api_key":' + " \t\r\n".repeat(80);
    for (const out of streamEverySplit(input)) expect(out).toBe(input);
    const large = '{"api_key":' + " ".repeat(100 * 1024);
    expect(streamBySize(large, 64)).toBe(large);
  });

  test("work stays linear for a megabyte of whitespace in small chunks", () => {
    measureWhitespace(4096, 64);
    const small = measureWhitespace(128 * 1024, 64);
    const big = measureWhitespace(1024 * 1024, 64);
    expect(big).toBeLessThan(1500);
    expect(big / Math.max(small, 2)).toBeLessThan(16);
  });
});

describe("stream partition property for streamed secrets", () => {
  const jsonSecret = "PartitionSecret_1234567890";
  const patternSecret = ["sk-", "proj-", "PartitionKey1234567890"].join("");
  const pemBody = ["MIIEowIBAAKCAQEA", "PartitionPemBody"].join("") + "A".repeat(40);
  const pem = [
    ["-----BEGIN ", "RSA PRIVATE KEY-----"].join(""),
    pemBody,
    "shortPemTail",
    ["-----END ", "RSA PRIVATE KEY-----"].join(""),
  ].join("\n");

  const secretInputs: Array<{ input: string; hidden: string[] }> = [
    {
      input: `{"api_keys":["${jsonSecret}","OtherPartitionSecret_987654321"]} done`,
      hidden: [jsonSecret, "OtherPartitionSecret_987654321"],
    },
    {
      input: `prefix ${patternSecret} suffix`,
      hidden: [patternSecret],
    },
    {
      input: `before ${pem} after`,
      hidden: [pemBody, "shortPemTail"],
    },
  ];

  const cleanInputs = [
    "plain prose with no credentials at all",
    '{"token":"count","tokens":12,"note":"hello world"}',
    '{"api_key":' + " ".repeat(300),
    `${"a".repeat(200)} ordinary words ${"b".repeat(200)}`,
  ];

  test("every split position never exposes a secret", () => {
    for (const { input, hidden } of secretInputs) {
      for (const out of streamEverySplit(input)) {
        for (const value of hidden) expect(out).not.toContain(value);
      }
    }
  });

  test("random split positions never expose a secret", () => {
    let seed = 123456789;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed;
    };
    for (const { input, hidden } of secretInputs) {
      for (let trial = 0; trial < 40; trial++) {
        const parts: string[] = [];
        let pos = 0;
        while (pos < input.length) {
          const step = 1 + (rand() % 17);
          parts.push(input.slice(pos, pos + step));
          pos += step;
        }
        const out = streamAll(input, parts);
        for (const value of hidden) expect(out).not.toContain(value);
      }
    }
  });

  test("every split position leaves clean text byte-identical", () => {
    for (const input of cleanInputs) {
      for (const out of streamEverySplit(input)) expect(out).toBe(input);
    }
  });

  test("random split positions leave clean text byte-identical", () => {
    let seed = 987654321;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) >>> 0;
      return seed;
    };
    for (const input of cleanInputs) {
      for (let trial = 0; trial < 20; trial++) {
        const parts: string[] = [];
        let pos = 0;
        while (pos < input.length) {
          const step = 1 + (rand() % 23);
          parts.push(input.slice(pos, pos + step));
          pos += step;
        }
        expect(streamAll(input, parts)).toBe(input);
      }
    }
  });
});
