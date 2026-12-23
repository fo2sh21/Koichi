import { describe, expect, test } from "bun:test";
import { StreamScrubber, scrubStringWithFlag } from "../src/core/scrub.ts";

const B = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
const E = ["-----END ", "RSA PRIVATE KEY-----"].join("");

function streamBySize(text: string, size: number): string {
  const sc = new StreamScrubber();
  let out = "";
  for (let i = 0; i < text.length; i += size) out += sc.push(text.slice(i, i + size));
  return out + sc.flush();
}

describe("streamed PEM hold replays rejected text and matches token grammar", () => {
  const lines = Array.from({ length: 12 }, (_, i) => ("Q" + String.fromCharCode(65 + i)).repeat(32));

  test("secret tokens after a BEGIN header are re-scanned and redacted", () => {
    const gh = ["gh", "p_", "ZyXwVu98".repeat(5).slice(0, 36)].join("");
    for (const size of [1, 3, 7, 200]) {
      const out = streamBySize(`${B}\n${gh} and text ${"w ".repeat(100)}`, size);
      expect(out).not.toContain("ZyXwVu98");
    }
    for (const pad of [0, 3, 10, 30, 60, 90]) {
      const out = streamBySize(`${B}\n${" ".repeat(pad)}${gh} and text ${"w ".repeat(100)}`, 7);
      expect(out).not.toContain("ZyXwVu98");
    }
    const sk = ["sk-", "proj-", "ZyXwVu98".repeat(12)].join("");
    for (const size of [1, 7, 50]) {
      const out = streamBySize(`${B}\n${lines[0]}\n${sk} text ${"w ".repeat(100)}`, size);
      expect(out).not.toContain("ZyXwVu98");
    }
  });

  test("secret token right after END on the same line is re-scanned", () => {
    const gh = ["gh", "p_", "ZyXwVu98".repeat(5).slice(0, 36)].join("");
    const big = `${B}\n${(lines[0]! + "\n").repeat(1200)}${E} ${gh} tail`;
    const out = streamBySize(big, 64);
    expect(out).not.toContain("ZyXwVu98");
    expect(out).toEndWith("tail");
  });

  test("secret token at EOF after BEGIN without newline is redacted on flush", () => {
    const gh = ["gh", "p_", "ZyXwVu98".repeat(5).slice(0, 36)].join("");
    const out = streamBySize(`${B}\n${gh}`, 7);
    expect(out).not.toContain("ZyXwVu98");
  });

  test("trailing spaces and space-joined PEM keys are scrubbed like whole text", () => {
    for (const sep of ["  \n", " "]) {
      const text = `see ${[B, ...lines, E].join(sep)}\ndone`;
      expect(scrubStringWithFlag(text).out).not.toContain(lines[0]!.slice(0, 20));
      for (const size of [1, 5, 40, 333]) {
        const out = streamBySize(text, size);
        for (const l of lines) expect(out).not.toContain(l.slice(0, 20));
        expect(out).toEndWith("done");
      }
    }
  });

  test("a short word inside a space-joined key with a header line does not end the hold", () => {
    for (const sep of [" ", "\t"]) {
      const body = [lines[0]!, "Ab3dE7g", lines[1]!, lines[2]!];
      const text = `see ${[B, "Proc-Type: 4,ENCRYPTED", "", ...body].join(sep)} and later text ${"w ".repeat(20000)}done`;
      const whole = scrubStringWithFlag(text).out;
      for (const size of [1, 7, 200]) {
        const out = streamBySize(text, size);
        for (const l of lines.slice(0, 3)) {
          expect(whole).not.toContain(l.slice(0, 20));
          expect(out).not.toContain(l.slice(0, 20));
        }
        expect(out).toEndWith("w done");
      }
    }
  });

  test("60k single-line key body stays fast and is scrubbed", () => {
    const text = `${B}\n${"QUJD".repeat(15000)}\n${E} end`;
    const t0 = performance.now();
    const out = streamBySize(text, 64);
    const ms = performance.now() - t0;
    expect(out).toBe("[REDACTED:VALUE] end");
    expect(ms).toBeLessThan(100);
  });

  test("BEGIN followed by ordinary prose keeps prose byte-identical", () => {
    const text = `${B}\nThis is ordinary prose.\nIt stays exactly as written.`;
    for (const size of [1, 5, 64]) {
      expect(streamBySize(text, size)).toBe(
        `[REDACTED:VALUE]\nThis is ordinary prose.\nIt stays exactly as written.`,
      );
    }
    const shortTail = `${B}\n${lines[0]}\n${lines[1]}\nshort123\nordinary text stays`;
    for (const size of [1, 7, 64]) {
      expect(streamBySize(shortTail, size)).toBe(`[REDACTED:VALUE]\nshort123\nordinary text stays`);
    }
  });

  test("second BEGIN after rejected text is still handled without looping", () => {
    const gh = ["gh", "p_", "ZyXwVu98".repeat(5).slice(0, 36)].join("");
    const text = `${B}\nprose line\n${B}\n${lines[0]}\n${lines[1]}\n${E} ${gh} done`;
    const out = streamBySize(text, 11);
    expect(out).toContain("prose line");
    expect(out).not.toContain(lines[0]!.slice(0, 20));
    expect(out).not.toContain("ZyXwVu98");
    expect(out).toEndWith("done");
  });

  test("the last key line is dropped whatever character ends it, and with space-joined headers", () => {
    for (const end of ['"', "'", ",", "\\", "\\x", ":", "===", ". done"]) {
      for (const head of ["\n", "\nProc-Type: 4,ENCRYPTED\n", " Proc-Type: 4,ENCRYPTED DEK-Info: AES-128-CBC,00112233445566778899AABBCCDDEEFF  "]) {
        const text = `KEY="${B}${head}${lines.slice(0, 3).join(head.endsWith("\n") ? "\n" : " ")}${end}`;
        for (const size of [1, 7, 200, 1000]) {
          for (const more of ["", " and later text"]) {
            const out = streamBySize(text + more, size);
            for (const l of lines.slice(0, 3)) expect(out).not.toContain(l.slice(0, 20));
            expect(out).toEndWith(more);
          }
        }
      }
    }
  });
});
