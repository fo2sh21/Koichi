import { describe, expect, test } from "bun:test";
import { scrubJsonFieldsInText, scrubStringWithFlag } from "../src/core/scrub.ts";
import { bgRingOutputText } from "../src/tools/run_cmd/bg-ring.ts";

describe("truncated JSON fields", () => {
  test("malformed object and array text redact secret-named fields", () => {
    const key = ["SYNTH", "JsonField", "Value", "1234567890"].join("_");
    const obj = `{"api_key":"${key}","pad":"${"y".repeat(2000)}"`;
    const arr = `[{"password":"${key}","pad":1},`;

    expect(scrubStringWithFlag(obj).out).not.toContain(key);
    expect(scrubStringWithFlag(arr).out).not.toContain(key);
    expect(scrubJsonFieldsInText(`prefix {"api_key":"${key}"`)).not.toContain(key);
  });

  test("valid JSON and ordinary source text are not over-redacted", () => {
    const json = `{"tokenCount": 3, "label": "ready"}`;
    expect(scrubStringWithFlag(json).out).toBe(json);

    const source = `{\n  "tokenCount": 3,\n  "enabled": true,\n}`;
    expect(scrubStringWithFlag(source).out).toBe(source);

    const pkg = `{"name":"demo","version":"1.0.0","dependencies":{"left-pad":"1.3.0"}`;
    expect(scrubStringWithFlag(pkg).out).toBe(pkg);

    const benign = `{"token":"count","mode":"fast"}`;
    expect(scrubStringWithFlag(benign).out).toBe(benign);
  });

  test("background ring text with an evicted opening brace redacts fields", () => {
    const key = ["SYNTH", "RingField", "Value", "abcdef123456"].join("_");
    const text = `${"x".repeat(5000)}{"api_key":"${key}","pad":"ok"}`;
    const bytes = Buffer.from(text, "utf8");
    const out = bgRingOutputText({ chunks: [bytes], keptBytes: bytes.length, totalBytes: bytes.length }, 1024);
    expect(out).not.toContain(key);
    expect(out).toContain('"pad":"ok"');
  });
});
