import { describe, expect, test } from "bun:test";
import { sanitizeText } from "../src/client/sanitize.ts";
import { scrubSecrets } from "../src/core/event-log.ts";
import { clean as exportClean } from "../src/daemon/sessions/export-render.ts";

const PART_A = ["sk-", "1234"].join("");
const PART_B = "567890abcdef";
const FULL = PART_A + PART_B;
const MARKER = "[REDACTED:VALUE]";
const BEL = "\x07";
const C1_ST = "\x9c";

const SPLITS: { name: string; sep: string }[] = [
  { name: "OSC + C1 ST (0x9c)", sep: `\x1b]0;hi there${C1_ST}` },
  { name: "DCS + BEL", sep: `\x1bP0;hi there${BEL}` },
  { name: "SOS + BEL", sep: `\x1bX0;hi there${BEL}` },
  { name: "PM + BEL", sep: `\x1b^0;hi there${BEL}` },
  { name: "APC + BEL", sep: `\x1b_0;hi there${BEL}` },
  { name: "C1 DCS (0x90) + BEL", sep: `\x900;hi there${BEL}` },
  { name: "C1 OSC (0x9d) + C1 ST", sep: `\x9d0;hi there${C1_ST}` },
  { name: "ESC + LF", sep: "\x1b\n" },
  { name: "ESC + TAB", sep: "\x1b\t" },
  { name: "ESC + non-ASCII (0xe9)", sep: "\x1b\u00e9" },
];

describe("escape-stripping parity between scrub probe and text sanitizer", () => {
  test("scrubSecrets followed by sanitizeText never unmasks split secrets", () => {
    for (const s of SPLITS) {
      const input = `err: ${PART_A}${s.sep}${PART_B}`;
      const scrubbed = scrubSecrets(input) as string;
      const afterSanitize = sanitizeText(scrubbed);
      expect(afterSanitize, `unmasked via sanitizeText for ${s.name}`).not.toContain(FULL);
      expect(afterSanitize, s.name).toContain(MARKER);
    }
  });

  test("export clean never unmasks string-introducer split secrets", () => {
    for (const intro of ["\x1bP", "\x1bX", "\x1b^", "\x1b_", "\x1b]", "\x90", "\x9d"]) {
      for (const term of [BEL, C1_ST]) {
        const input = `err: ${PART_A}${intro}0;hi there${term}${PART_B}`;
        const output = exportClean(input);
        expect(output, `${JSON.stringify(intro)} + ${JSON.stringify(term)}`).not.toContain(FULL);
        expect(output, JSON.stringify(intro)).toContain(MARKER);
      }
    }
  });

  test("sanitizer consumes ESC plus one character and both C1 string terminators", () => {
    expect(sanitizeText("a\x1b\nb")).toBe("ab");
    expect(sanitizeText("a\x1b\tb")).toBe("ab");
    expect(sanitizeText(`a\x1b]0;title${C1_ST}b`)).toBe("ab");
    expect(sanitizeText(`a\x1bP0;data${BEL}b`)).toBe("ab");
    expect(sanitizeText(`a\x90data${BEL}b`)).toBe("ab");
    expect(sanitizeText("x\x1b[31my\x1b[0mz")).toBe("xyz");
  });

  test("text that ends inside an escape sequence loses only that sequence", () => {
    for (const tail of ["\x1b]0;title", "\x9d0;title", "\x1bPdata", "\x90data", "\x1b[31", "\x9b31", "\x1b["]) {
      expect(sanitizeText(`ok${tail}`), JSON.stringify(tail)).toBe("ok");
    }
  });

  test("clean text without secrets stays unchanged", () => {
    const safe = "build finished\npath: C:/tmp/example/project\nstatus: ok\n";
    expect(exportClean(safe)).toBe(safe);
    expect(sanitizeText(safe)).toBe(safe);
    expect(scrubSecrets(safe)).toBe(safe);
  });
});
