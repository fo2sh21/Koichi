import { expect, test } from "bun:test";
import { bgRingAppend, bgRingOutputText, type BgRing } from "../src/tools/run_cmd/bg-ring.ts";

const ringBegin = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
const ringKeyLine = (i: number): string => `${i}Kq7`.padEnd(64, "AbC9xY+/zQ");

function ringRead(text: string, cap: number, size: number): string {
  const entry: BgRing = { chunks: [], keptBytes: 0, totalBytes: 0 };
  const bytes = Buffer.from(text);
  for (let o = 0; o < bytes.length; o += size) bgRingAppend(entry, bytes.subarray(o, o + size), cap);
  return bgRingOutputText(entry, cap);
}

test("a lone key header does not hide the background output after it", () => {
  const out = ringRead(`${ringBegin}\n${"GET /index 200 in 4 ms\n".repeat(4000)}`, 1024, 300);
  expect(out).toEndWith("GET /index 200 in 4 ms\n");
  expect(out).not.toContain("[REDACTED");
});

test("a key that starts far before the visible output stays hidden while it is written", () => {
  const body = Array.from({ length: 110 }, (_, i) => ringKeyLine(100 + i));
  for (const lines of [80, 100, 110]) {
    for (const end of ["", " done é\nlater line\n"]) {
      const out = ringRead(`start é\n${ringBegin}\n${body.slice(0, lines).join("\n")}${end}`, 1024, 777);
      for (const l of body.slice(0, lines)) expect(out).not.toContain(l.slice(0, 20));
      expect(out).toContain("[REDACTED:VALUE]");
      if (end) expect(out).toEndWith("later line\n");
    }
  }
});
