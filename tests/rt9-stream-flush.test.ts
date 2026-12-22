import { describe, expect, test } from "bun:test";
import { StreamScrubber, registerLoadedSecret, scrubStringWithFlag } from "../src/core/scrub.ts";

const pctAll = (s: string) =>
  [...Buffer.from(s, "utf8")].map((b) => "%" + b.toString(16).toUpperCase().padStart(2, "0")).join("");

describe("stream scrubber flush, quote pairing, large buffers, and double percent encoding", () => {
  test("flush redacts an unclosed JSON field value to the end of the buffer", () => {
    const val = ["SYNTH", "Unclosed", "Value987654"].join("");
    const sc = new StreamScrubber();
    const out = sc.push('{"api_key":"' + val) + sc.flush();
    expect(out).not.toContain(val);
    expect(out).toBe('{"api_key":"[REDACTED]');
  });

  test("flush redacts an unclosed JSON array under a secret-named field", () => {
    const val = ["SYNTH", "UnclosedArr", "Value987654"].join("");
    const sc = new StreamScrubber();
    const out = sc.push('{"api_keys":["' + val) + sc.flush();
    expect(out).not.toContain(val);
    expect(out).toBe('{"api_keys":[REDACTED]');
  });

  test("an unmatched quote in prose does not hide a following JSON field", () => {
    const val = ["SYNTH", "AfterQuote", "Value98765"].join("");
    const sc = new StreamScrubber();
    const out = sc.push('say "hello {"api_key":"' + val + '"}') + sc.flush();
    expect(out).not.toContain(val);
    expect(out).toBe('say "hello {"api_key":"[REDACTED]"}');
  });

  test("an encoded value after a >1 MiB JSON field is still redacted", () => {
    const key = ["sk-", "proj-", "SYNTH1234567890abcdef"].join("");
    const b64 = Buffer.from(key, "utf8").toString("base64");
    const sc = new StreamScrubber();
    const payload = '{"api_key":"' + "x".repeat(1_050_000) + '"} ' + b64;
    const out = sc.push(payload) + sc.flush();
    expect(out.includes(b64)).toBe(false);
  });

  test("double percent-encoded loaded value is redacted in the stream", () => {
    const loaded = ["SYNTH_", "LONG_LOADED_", "X".repeat(60)].join("");
    registerLoadedSecret(loaded);
    const enc = pctAll(pctAll(loaded));
    const input = "ok ".repeat(50) + enc + " done";
    const sc = new StreamScrubber();
    let out = "";
    for (let i = 0; i < input.length; i += 16) out += sc.push(input.slice(i, i + 16));
    out += sc.flush();
    expect(out).not.toContain("%25");
    expect(out).toContain("[REDACTED:VALUE]");
  });

  test("labels and benign text are unchanged", () => {
    for (const safe of ['{"token":"count"}', '{"name":"alice', "plain prose without anything hidden", "emoji 👨‍👩‍👧‍👦 ok"]) {
      const sc = new StreamScrubber();
      expect(sc.push(safe) + sc.flush()).toBe(safe);
    }
  });
});

describe("stream scrubber chunking property", () => {
  const secret = ["PROP_", "Stream_", "Chunk_", "Value_12345"].join("");

  test("split at every position and at random positions never leaks and keeps clean text identical", () => {
    registerLoadedSecret(secret);
    const withSecrets = [
      `before ${secret} after`,
      `say "hello {"api_key":"${secret}"} ok`,
      `data {"api_key":"${secret}`,
      `data {"api_keys":["a","${secret}`,
      `x={"token":"${secret}"} y`,
    ];
    const clean = [
      "plain text with spaces and punctuation.",
      '{"name":"alice","tokens":12}',
      "emoji 👨‍👩‍👧‍👦 and colored \x1b[32mok\x1b[0m",
      "خط عربي و فارسی می‌رود\r\nnext line",
    ];
    for (const text of withSecrets) {
      for (let split = 0; split <= text.length; split++) {
        const sc = new StreamScrubber();
        const out = sc.push(text.slice(0, split)) + sc.push(text.slice(split)) + sc.flush();
        expect(out).not.toContain(secret);
      }
      for (let t = 0; t < 25; t++) {
        const sc = new StreamScrubber();
        let out = "";
        let i = 0;
        while (i < text.length) {
          const size = 1 + ((t * 7 + i * 13) % 11);
          out += sc.push(text.slice(i, i + size));
          i += size;
        }
        out += sc.flush();
        expect(out).not.toContain(secret);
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
});

describe("long pattern secrets streamed in small chunks", () => {
  const alpha = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz0123456789";
  const chars = Array.from({ length: 3000 }, (_, i) => alpha[(i * 37 + 11) % alpha.length]).join("");
  const prefixes = [
    ["sk-", "proj-"].join(""),
    ["gh", "p_"].join(""),
    ["github", "_pat_"].join(""),
    ["AI", "za"].join(""),
  ];
  const streamAll = (text: string, chunkSize: number): string => {
    const sc = new StreamScrubber();
    let out = "";
    for (let i = 0; i < text.length; i += chunkSize) out += sc.push(text.slice(i, i + chunkSize));
    return out + sc.flush();
  };

  test("pattern key bodies never leak across chunk sizes", () => {
    for (const prefix of prefixes) {
      for (const len of [900, 3000]) {
        const body = chars.slice(0, len);
        const text = `pre ${prefix}${body} post tail`;
        for (const chunkSize of [1, 7, 64, 257, 1000]) {
          const out = streamAll(text, chunkSize);
          let leaked = false;
          for (let i = 0; i + 12 <= body.length; i++) {
            if (out.includes(body.slice(i, i + 12))) {
              leaked = true;
              break;
            }
          }
          expect(leaked).toBe(false);
        }
      }
    }
  });
});

describe("plural secret field names", () => {
  const val = ["Sec", "Val", "1234"].join("");
  const safe = ['{"tokens":["hello","world"]}', '{"tokens":"512"}', '{"max_tokens":"4096"}'];
  const hidden = [
    `{"api_keys":["${val}"]}`,
    `{"access_tokens":["${val}"]}`,
    `{"passwords":"${val}"}`,
    `{"secrets":"${val}"}`,
  ];
  const streamAll = (text: string, chunkSize: number): string => {
    const sc = new StreamScrubber();
    let out = "";
    for (let i = 0; i < text.length; i += chunkSize) out += sc.push(text.slice(i, i + chunkSize));
    return out + sc.flush();
  };

  test("plural secret fields are redacted while token metadata stays unchanged", () => {
    for (const text of safe) {
      expect(scrubStringWithFlag(text).out).toBe(text);
      expect(streamAll(text, 5)).toBe(text);
    }
    for (const text of hidden) {
      expect(scrubStringWithFlag(text).out).not.toContain(val);
      expect(scrubStringWithFlag(text).out).toContain("[REDACTED]");
      expect(streamAll(text, 5)).not.toContain(val);
      expect(streamAll(text, 5)).toContain("[REDACTED]");
    }
  });
});
