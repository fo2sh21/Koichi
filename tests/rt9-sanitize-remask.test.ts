import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { sanitizeText } from "../src/client/sanitize.ts";
import { hasSecretValue, scrubStringWithFlag, StreamScrubber, stripTerminalEscapes } from "../src/core/scrub.ts";
import { sanitizeLine } from "../src/runtime/doctor/helpers.ts";
import { deniedStderrLine } from "../src/runtime/exec/exec.ts";
import { sanitizeCliText, sanitizedWriteErr } from "../src/runtime/cli-sanitize.ts";

const makeSecret = (mid: string) => ["sk-", mid, "proj-", "SYNTH", "9876543210", "abcdef"].join("");
const expected = ["sk-", "proj-", "SYNTH", "9876543210", "abcdef"].join("");
const marker = "[REDACTED:VALUE]";

const SPLITTERS: [string, string][] = [
  ["ESC =", "\x1b="],
  ["ESC >", "\x1b>"],
  ["ESC \\", "\x1b\\"],
  ["RLO U+202E", "\u202e"],
  ["LRI U+2066", "\u2066"],
  ["LRM U+200E", "\u200e"],
  ["RLM U+200F", "\u200f"],
  ["VS16 U+FE0F", "\ufe0f"],
  ["TAG U+E0001", String.fromCodePoint(0xe0001)],
];

describe("A-02: escape/format-split secrets are detected and never unmasked", () => {
  test("scrubbing redacts every splitter and leaves surrounding text intact", () => {
    for (const [label, mid] of SPLITTERS) {
      const input = `before ${makeSecret(mid)} after`;
      const result = scrubStringWithFlag(input);
      expect(result.matchedSecretValue, label).toBe(true);
      expect(result.out, label).toBe(`before ${marker} after`);
      expect(hasSecretValue(input), label).toBe(true);
    }
  });

  test("scrubbing redacts a U+034F-split key", () => {
    const input = `before ${makeSecret("\u034f")} after`;
    const result = scrubStringWithFlag(input);
    expect(result.matchedSecretValue).toBe(true);
    expect(result.out).toBe(`before ${marker} after`);
  });

  test("unterminated string introducers do not hide a U+200B-split key", () => {
    const introducers: [string, string][] = [
      ["ESC ] OSC", "\x1b]0;title "],
      ["ESC P DCS", "\x1bPqdata "],
      ["ESC X SOS", "\x1bXdata "],
      ["ESC ^ PM", "\x1b^data "],
      ["ESC _ APC", "\x1b_data "],
      ["C1 OSC U+009D", "\u009d0;title "],
      ["C1 DCS U+0090", "\u0090qdata "],
      ["C1 SOS U+0098", "\u0098data "],
      ["C1 PM U+009E", "\u009edata "],
      ["C1 APC U+009F", "\u009fdata "],
    ];
    for (const [label, intro] of introducers) {
      const input = `${intro}before ${makeSecret("\u200b")} after`;
      const result = scrubStringWithFlag(input);
      expect(result.matchedSecretValue, label).toBe(true);
      expect(result.out, label).toBe(`${intro}before ${marker} after`);
    }
  });

  test("stream scrubber redacts every splitter across splitter boundaries", () => {
    for (const [label, mid] of SPLITTERS) {
      const text = `before ${makeSecret(mid)} after`;
      const splitAt = text.indexOf(mid);
      for (const cut of [splitAt, splitAt + mid.length]) {
        const scrubber = new StreamScrubber();
        const out = scrubber.push(text.slice(0, cut)) + scrubber.push(text.slice(cut)) + scrubber.flush();
        expect(out, `${label} cut ${cut}`).toBe(`before ${marker} after`);
      }
    }
  });

  test("stripTerminalEscapes keeps its fixed output", () => {
    expect(stripTerminalEscapes("a\x1b=mb")).toBe("a=mb");
    expect(stripTerminalEscapes("a\x1b[31mb\x1b[0mc")).toBe("abc");
    expect(stripTerminalEscapes("a\x1b]0;title\x07b")).toBe("ab");
    expect(stripTerminalEscapes("a\x1b]0;title")).toBe("a]0;title");
    expect(stripTerminalEscapes("a\u200bb")).toBe("a\u200bb");
    expect(stripTerminalEscapes("a\u034fb")).toBe("a\u034fb");
  });

  test("doctor sanitizeLine does not unmask split values", () => {
    for (const [label, mid] of SPLITTERS) {
      const rendered = sanitizeLine(`err: ${makeSecret(mid)}`);
      expect(rendered, `sanitizeLine leaked for ${label}`).not.toContain(expected);
      expect(rendered, label).toContain(marker);
    }
  });

  test("exec deniedStderrLine re-scrubs after sanitizing raw and already-scrubbed reasons", () => {
    for (const [label, mid] of SPLITTERS) {
      for (const reason of [`raw ${makeSecret(mid)}`, scrubStringWithFlag(makeSecret(mid)).out]) {
        const line = deniedStderrLine({ type: "ask.resolved", decision: "denied", reason });
        expect(line ?? "", `deniedStderrLine leaked for ${label}`).not.toContain(expected);
        expect(line ?? "", label).toContain(marker);
      }
    }
  });

  test("CLI text and error writes re-scrub after sanitizing", () => {
    for (const [label, mid] of SPLITTERS) {
      const text = `cli ${makeSecret(mid)}`;
      const output = sanitizeCliText(text);
      expect(output, `sanitizeCliText leaked for ${label}`).not.toContain(expected);
      expect(output, label).toContain(marker);

      const lines: string[] = [];
      sanitizedWriteErr((line) => lines.push(line))(text);
      expect(lines, `sanitizedWriteErr leaked for ${label}`).toEqual([`cli ${marker}`]);
    }
  });

  test("CLI text keeps home paths and JSON layout", () => {
    const path = join(homedir(), "profiles", "m.json");
    expect(sanitizeCliText(`profile: ${path}`)).toBe(`profile: ${path}`);
    const pretty = JSON.stringify({ key: `k ${makeSecret("")}`, n: 1 }, null, 2);
    expect(sanitizeCliText(pretty)).toBe(JSON.stringify({ key: `k ${marker}`, n: 1 }, null, 2));
  });

  test("sanitizeText still strips every splitter and normalizes CRLF", () => {
    for (const [label, mid] of SPLITTERS) {
      expect(sanitizeText(`a${mid}b`), label).toBe("ab");
    }
    expect(sanitizeText("a\r\nb")).toBe("a\nb");
    expect(sanitizeText("x\x1b[31my\x1b[0mz")).toBe("xyz");
  });

  test("clean text without split values stays byte-identical through scrubbing", () => {
    const safe = [
      "alpha\r\nbeta\r\ngamma\r\n",
      "build \x1b[32mpassed\x1b[0m in \x1b[1m12ms\x1b[0m",
      "family: 👨‍👩‍👧‍👦 ok",
      "من می‌روم به خانه",
      `sk-\nproj-${expected.slice(3)}`,
      `sk-\r\nproj-${expected.slice(3)}`,
    ];
    for (const text of safe) {
      const result = scrubStringWithFlag(text);
      expect(result.out).toBe(text);
      expect(result.matchedSecretValue).toBe(false);
      expect(hasSecretValue(text)).toBe(false);
    }
  });
});
