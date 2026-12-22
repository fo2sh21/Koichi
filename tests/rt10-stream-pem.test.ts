import { describe, expect, test } from "bun:test";
import { StreamScrubber } from "../src/core/scrub.ts";

function streamAll(text: string, chunkSize: number): string {
  const sc = new StreamScrubber();
  let out = "";
  for (let i = 0; i < text.length; i += chunkSize) out += sc.push(text.slice(i, i + chunkSize));
  return out + sc.flush();
}

const MARKER = "[REDACTED:VALUE]";
const HDR = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
const FTR = ["-----END ", "RSA PRIVATE KEY-----"].join("");

function bodyLine(tag: string): string {
  const prefix = ["MIIEowIBAAKCAQEA", tag].join("");
  return prefix + "A".repeat(64 - prefix.length);
}

describe("streamed private keys use a multi-line PEM hold", () => {
  test("all body lines and the END footer are hidden for small chunks", () => {
    const lines = Array.from({ length: 10 }, (_, i) => bodyLine(String(i).padStart(2, "0")));
    const last = "BBBBCCCCDDDDEEEE" + "B".repeat(48);
    const pem = [HDR, ...lines, last, FTR].join("\n");
    for (const size of [1, 7, 10, 64]) {
      const out = streamAll(`before ${pem} after`, size);
      expect(out).toBe(`before ${MARKER} after`);
      for (const part of [...lines, last, FTR]) expect(out).not.toContain(part);
    }
  });

  test("Proc-Type and DEK-Info headers and blank lines are consumed with the key", () => {
    const lines = [bodyLine("a"), bodyLine("b"), "short123"];
    const pem = [
      HDR,
      "Proc-Type: 4,ENCRYPTED",
      "DEK-Info: AES-128-CBC,0123456789ABCDEF0123456789ABCDEF",
      "",
      ...lines,
      FTR,
    ].join("\n");
    for (const size of [5, 13]) {
      const out = streamAll(`${pem} end`, size);
      expect(out).toBe(`${MARKER} end`);
      expect(out).not.toContain("Proc-Type");
      expect(out).not.toContain("DEK-Info");
      expect(out).not.toContain("short123");
    }
  });

  test("ordinary prose after a BEGIN line is shown", () => {
    const text = `${HDR}\nThis is ordinary prose.\nIt stays exactly as written.`;
    for (const size of [1, 10, 100]) {
      expect(streamAll(text, size)).toBe(`${MARKER}\nThis is ordinary prose.\nIt stays exactly as written.`);
    }
    const sameLine = `x ${HDR} y`;
    for (const size of [1, 2, 5]) expect(streamAll(sameLine, size)).toBe(`x ${MARKER} y`);
  });

  test("a key over the hold limit drops input until END and keeps the suffix", () => {
    const body = (bodyLine("z") + "\n").repeat(1200);
    const pem = `${HDR}\n${body}${FTR} tail`;
    const out = streamAll(pem, 37);
    expect(out).toBe(`${MARKER} tail`);
    expect(out.split(MARKER).length - 1).toBe(1);
  });

  test("text without a private key header stays unchanged", () => {
    for (const safe of [
      `-----BEGIN CERTIFICATE-----\nnot a private key\n-----END CERTIFICATE-----`,
      "ordinary text with no key material",
      "sk- prefix without enough characters",
    ]) {
      expect(streamAll(safe, 7)).toBe(safe);
    }
  });
});
