import { describe, expect, test } from "bun:test";
import { StreamScrubber } from "../src/core/scrub.ts";

function streamAll(text: string, chunkSize: number): string {
  const sc = new StreamScrubber();
  let out = "";
  for (let i = 0; i < text.length; i += chunkSize) out += sc.push(text.slice(i, i + chunkSize));
  return out + sc.flush();
}

describe("closed secret spans straddling the stream cut", () => {
  test("long closed JSON string field is redacted in one chunk", () => {
    const secret = "S".repeat(1000);
    const input = `{"api_key":"${secret}"} ok`;
    const sc = new StreamScrubber();
    expect(sc.push(input) + sc.flush()).toBe('{"api_key":"[REDACTED]"} ok');
  });

  test("long closed JSON array and object fields are redacted in one chunk", () => {
    const secret = "Q".repeat(1000);
    const arr = `{"api_keys":["${secret}","SECOND_SECRET_999"]} ok`;
    const sc1 = new StreamScrubber();
    const out1 = sc1.push(arr) + sc1.flush();
    expect(out1).not.toContain(secret);
    expect(out1).not.toContain("SECOND_SECRET_999");
    expect(out1).toBe('{"api_keys":["[REDACTED]","[REDACTED]"]} ok');

    const obj = `{"api_key":{"k":"${secret}","k2":"SECOND_OBJ_999"}} ok`;
    const sc2 = new StreamScrubber();
    const out2 = sc2.push(obj) + sc2.flush();
    expect(out2).not.toContain(secret);
    expect(out2).not.toContain("SECOND_OBJ_999");
    expect(out2).toBe('{"api_key":{"k":"[REDACTED]","k2":"[REDACTED]"}} ok');
  });

  test("long secret pattern straddling the cut is emitted immediately", () => {
    const fakeKey = ["sk-", "proj-", "Straddle", "Value1234567890"].join("");
    const prefix = "a".repeat(200) + " ";
    const sc = new StreamScrubber();
    const out = sc.push(prefix + fakeKey + " tail") + sc.flush();
    expect(out).toBe(prefix + "[REDACTED:VALUE] tail");
  });

  test("clean text near the cut stays byte-identical", () => {
    const text = "plain prose with a token label " + '{"token":"count","tokens":12}' + " and more words ".repeat(20);
    expect(streamAll(text, 7)).toBe(text);
  });
});
