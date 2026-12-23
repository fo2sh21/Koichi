import { describe, expect, test } from "bun:test";
import { scrubStringLarge, scrubStringWithFlag, StreamScrubber } from "../src/core/scrub.ts";
import { bgRingAppend, bgRingOutputText, type BgRing } from "../src/tools/run_cmd/bg-ring.ts";

const BEGIN = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
const END = ["-----END ", "PRIVATE KEY-----"].join("");
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const LINES = Array.from({ length: 26 }, (_, i) =>
  Array.from({ length: i === 25 ? 58 : 64 }, (_, j) => ALPHABET[(i * 29 + j * 17 + i * j) % 64]).join(""),
);

function wrap(line: string, widths: readonly number[]): string[] {
  const out: string[] = [];
  let at = 0;
  for (let k = 0; at < line.length; k++) {
    const width = widths[k % widths.length]!;
    out.push(line.slice(at, at + width));
    at += width;
  }
  return out;
}

function stream(text: string, size: number): string {
  const scrubber = new StreamScrubber();
  let out = "";
  for (let i = 0; i < text.length; i += size) out += scrubber.push(text.slice(i, i + size));
  return out + scrubber.flush();
}

function ring(text: string, cap: number): string {
  const entry: BgRing = { chunks: [], keptBytes: 0, totalBytes: 0 };
  const bytes = Buffer.from(text);
  for (let o = 0; o < bytes.length; o += 333) bgRingAppend(entry, bytes.subarray(o, o + 333), cap);
  return bgRingOutputText(entry, cap);
}

const VIEWS: [string, (text: string) => string][] = [
  ["whole", (t) => scrubStringWithFlag(t).out],
  ["large", scrubStringLarge],
  ...[1, 7, 33, 200].map((n): [string, (t: string) => string] => [`stream ${n}`, (t) => stream(t, n)]),
  ["background output", (t) => scrubStringWithFlag(ring(t, 1024 * 1024)).out],
];

const SHAPES: [string, number[]][] = [
  ["50 columns", [50]],
  ["52 columns", [52]],
  ["40 then two short pieces", [40, 12, 12]],
  ["20 columns", [20]],
];

describe("a private key re-wrapped so long lines are followed by short ones", () => {
  for (const [shape, widths] of SHAPES) {
    const pieces = LINES.flatMap((l) => wrap(l, widths));
    for (const [view, scrub] of VIEWS) {
      test(`${shape}, ${view}`, () => {
        for (const sep of ["\n", "\r\n", "\\n"]) {
          const out = scrub(`before\n${[BEGIN, ...pieces, END].join(sep)}\nafter the key.`);
          expect(out).toBe("before\n[REDACTED:VALUE]\nafter the key.");
        }
      });
      test(`${shape}, ${view}, cut off`, () => {
        for (let keep = 1; keep <= 12; keep++) {
          const body = [BEGIN, ...pieces.slice(0, keep)].join("\n");
          for (const cut of [body, `${body}\n`, body.slice(0, -3)]) {
            const out = scrub(`before\n${cut}`);
            expect(out.trimEnd()).toBe("before\n[REDACTED:VALUE]");
          }
        }
      });
    }
  }

  test("a last line that wraps into two short pieces is covered with its END line", () => {
    const text = `${BEGIN}\n${LINES[0]}\nAbCdEfGh1234\nZz9=\n${END}\nafter the key.`;
    for (const [, scrub] of VIEWS) expect(scrub(text)).toBe("[REDACTED:VALUE]\nafter the key.");
  });

  test("background output that starts inside a wrapped key hides the rest of it", () => {
    const pieces = LINES.flatMap((l) => wrap(l, [40, 12, 12]));
    const out = ring(`${BEGIN}\n${pieces.join("\n")}\n${END}\nafter the key.`, 600);
    for (const p of pieces) expect(out).not.toContain(p);
    expect(out).toBe("[REDACTED:VALUE]\nafter the key.");
  });

  test("ordinary text after a cut key stays", () => {
    const text = `${BEGIN}\n${LINES[0]}\nshort123\nordinary text stays, all of it.`;
    for (const [, scrub] of VIEWS) expect(scrub(text)).toBe("[REDACTED:VALUE]\nshort123\nordinary text stays, all of it.");
  });

  test("many near misses stay fast", () => {
    const text = `${BEGIN}\n${`${LINES[0]}\nab\ncd\n`.repeat(14_000)}`;
    const started = performance.now();
    scrubStringLarge(text);
    stream(text, 4096);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});
