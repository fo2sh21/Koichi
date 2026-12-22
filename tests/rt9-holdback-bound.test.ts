import { describe, expect, test } from "bun:test";
import { StreamScrubber } from "../src/core/scrub.ts";

function streamAll(text: string, chunkSize: number): string {
  const sc = new StreamScrubber();
  let out = "";
  for (let i = 0; i < text.length; i += chunkSize) out += sc.push(text.slice(i, i + chunkSize));
  return out + sc.flush();
}

function streamRandom(text: string, seed: number): string {
  const sc = new StreamScrubber();
  let out = "";
  let state = seed;
  let i = 0;
  while (i < text.length) {
    state = (state * 1664525 + 1013904223) >>> 0;
    const size = 1 + (state % 9);
    out += sc.push(text.slice(i, i + size));
    i += size;
  }
  return out + sc.flush();
}

describe("bounded holdback for large streamed values", () => {
  test("40 KiB unclosed JSON value in 10-char chunks is linear", () => {
    const payload = '{"api_key":"' + "a".repeat(40_000);
    const t0 = performance.now();
    const out = streamAll(payload, 10);
    const elapsedMs = performance.now() - t0;
    expect(out).toBe('{"api_key":"[REDACTED]');
    expect(elapsedMs).toBeLessThan(500);
  });

  test("1 MiB unclosed JSON value emits one marker and no value text", () => {
    const payload = '{"api_key":"' + "a".repeat(1_000_000);
    const t0 = performance.now();
    const out = streamAll(payload, 8);
    const elapsedMs = performance.now() - t0;
    expect(out).toBe('{"api_key":"[REDACTED]');
    expect(out.split("[REDACTED]").length - 1).toBe(1);
    expect(out).not.toContain("a".repeat(50));
    expect(elapsedMs).toBeLessThan(2000);
  });

  test("closed JSON string with escaped quote still finds the real end", () => {
    const val = "a".repeat(66_000) + '\\"' + "b".repeat(1_000);
    const text = '{"api_key":"' + val + '"} tail';
    const out = streamAll(text, 7);
    expect(out).toBe('{"api_key":"[REDACTED]"} tail');
    expect(out.split("[REDACTED]").length - 1).toBe(1);
    expect(out).not.toContain("b".repeat(20));
  });

  test("closed JSON array and object values are bounded and keep their suffix", () => {
    const arr = '{"api_keys":["' + "x".repeat(66_000) + '"]} tail';
    const arrOut = streamAll(arr, 11);
    expect(arrOut).toBe('{"api_keys":[REDACTED]} tail');
    expect(arrOut.split("[REDACTED]").length - 1).toBe(1);
    expect(arrOut).not.toContain("x".repeat(50));

    const obj = '{"api_key":{"x":"' + "y".repeat(66_000) + '"}} tail';
    const objOut = streamAll(obj, 13);
    expect(objOut).toBe('{"api_key":[REDACTED]} tail');
    expect(objOut.split("[REDACTED]").length - 1).toBe(1);
    expect(objOut).not.toContain("y".repeat(50));
  });

  test("40 KiB unclosed pattern key in 10-char chunks is linear", () => {
    const prefix = ["sk-", "proj-"].join("");
    const text = prefix + "a".repeat(40_000);
    const t0 = performance.now();
    const out = streamAll(text, 10);
    const elapsedMs = performance.now() - t0;
    expect(out).toBe("[REDACTED:VALUE]");
    expect(elapsedMs).toBeLessThan(500);
  });

  test("long pattern key over 64 KiB emits one marker and keeps following text", () => {
    const prefix = ["sk-", "proj-"].join("");
    const body = "a".repeat(70_000);
    for (const size of [7, 1000]) {
      const out = streamAll(`ok ${prefix}${body} tail`, size);
      expect(out).toBe("ok [REDACTED:VALUE] tail");
      expect(out.split("[REDACTED:VALUE]").length - 1).toBe(1);
      expect(out).not.toContain("a".repeat(50));
    }
  });
  test("fixed-length and short pattern keys keep neighboring text", () => {
    const fixed = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    expect(streamAll(`id ${fixed} ok`, 3)).toBe("id [REDACTED:VALUE] ok");
    const shortKey = ["sk-", "proj-", "AbCdEfGh"].join("");
    expect(streamAll(`id ${shortKey} ok`, 3)).toBe("id [REDACTED:VALUE] ok");
  });
});

describe("stream chunks preserve clean text and hide values", () => {
  const fakeKey = ["sk-", "proj-", "AbCdEfGhI234567890"].join("");
  const fieldVal = ["Synth", "Field", "Value987654"].join("");
  const hidden = [
    `before ${fakeKey} after`,
    `{"api_key":"${fieldVal}"} done`,
    `{"api_keys":["${fieldVal}","other"]} end`,
    `{"api_key":"prefix \\"${fieldVal}\\" suffix"} tail`,
  ];
  const clean = ["plain emoji 👨‍👩‍👧‍👦 ok", '{"token":"count"} {"max_tokens":"512"}', "line1\r\nline2"];

  test("every split position hides values and leaves clean text byte-identical", () => {
    for (const text of hidden) {
      const values = text.includes(fakeKey) ? [fakeKey, fieldVal] : [fieldVal];
      for (let split = 0; split <= text.length; split++) {
        const sc = new StreamScrubber();
        const out = sc.push(text.slice(0, split)) + sc.push(text.slice(split)) + sc.flush();
        for (const v of values) expect(out).not.toContain(v);
      }
    }
    for (const text of clean) {
      for (let split = 0; split <= text.length; split++) {
        const sc = new StreamScrubber();
        const out = sc.push(text.slice(0, split)) + sc.push(text.slice(split)) + sc.flush();
        expect(out).toBe(text);
      }
    }
  });

  test("random chunk sizes hide values and leave clean text byte-identical", () => {
    for (let seed = 1; seed <= 20; seed++) {
      for (const text of hidden) {
        const out = streamRandom(text, seed);
        expect(out).not.toContain(fakeKey);
        expect(out).not.toContain(fieldVal);
      }
      for (const text of clean) expect(streamRandom(text, seed)).toBe(text);
    }
  });
});
