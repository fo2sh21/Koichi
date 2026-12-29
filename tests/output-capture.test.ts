import { describe, expect, test } from "bun:test";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { RAW_OUTPUT_CAP, OutputCapture } from "../src/tools/run_cmd/output-capture.ts";

const EDGE = 400_000;
const TOTAL = 1_300_000;

function capture(text: string, chunk = 50_000): { output: string; truncated: boolean } {
  const c = new OutputCapture();
  const bytes = Buffer.from(text, "utf8");
  for (let i = 0; i < bytes.length; i += chunk) c.add(bytes.subarray(i, i + chunk));
  return c.finish();
}

const filler = (n: number): string => "plain words here ".repeat(Math.ceil(n / 17)).slice(0, n);

function at(items: [number, string][]): string {
  let out = "";
  for (const [offset, text] of items) out += filler(offset - out.length - 1) + "\n" + text;
  return `${out}\n${filler(TOTAL - out.length - 1)}`;
}

describe("secrets around the cuts of long output", () => {
  const body = ["SYNTHabc123", "def456ghi789", "jkl012mno345pqr67"].join("");
  const secrets: Record<string, string> = {
    assignment: ["aws_secret_", "access_key = ", body].join(""),
    colored: ["aws_secret_", "access_key = ", body.slice(0, 20), "\x1b[0m", body.slice(20)].join(""),
    token: ["sk-", "proj-", body, body].join(""),
    pem: [["-----BEGIN ", "RSA PRIVATE KEY-----"].join(""), ...Array(6).fill(body + "failerror"), ["-----END ", "RSA PRIVATE KEY-----"].join("")].join("\n"),
  };
  for (const [name, secret] of Object.entries(secrets)) {
    test(`${name}: no part is shown wherever the cut falls`, () => {
      for (let i = 1; i <= 8; i++) {
        const into = Math.floor((secret.length * i) / 9);
        const { output } = capture(at([[EDGE - into, secret], [650_000, `error: bad key ${secret}`], [TOTAL - EDGE - into, secret]]));
        for (let j = 0; j + 11 <= body.length; j++) expect(output.includes(body.slice(j, j + 11))).toBe(false);
        expect(output).toContain("chars not kept");
      }
    }, 20_000);
  }
});

describe("a loaded secret around the cuts of long output", () => {
  const secret = ["violet", "Harbor", "93", "quilt", "Meadow", "71", "tundra", "Pickle"].join("");
  registerLoadedSecret(secret);
  const places: Record<string, (into: number) => string> = {
    "start cut": (into) => at([[EDGE - into, secret]]),
    "end cut": (into) => at([[TOTAL - EDGE - into, secret]]),
    "batch boundary": (into) => at([[65_536 - into, secret], [131_072 - into, secret]]),
    "clipped error line": (into) => at([[650_000, `error: ${"y ".repeat(1000).slice(0, 1993 - into)}${secret} rest`]]),
  };
  for (const [name, build] of Object.entries(places)) {
    test(name, () => {
      for (const into of [1, 9, 22, 35, secret.length - 1]) {
        const { output } = capture(build(into));
        for (let j = 0; j + 6 <= secret.length; j++) expect(output.includes(secret.slice(j, j + 6))).toBe(false);
        expect(output).toContain("chars not kept");
      }
    }, 20_000);
  }
});

describe("long output", () => {
  test("up to the limit it is unchanged", () => {
    const text = "short\n".repeat(140_000);
    expect(text.length).toBeLessThan(RAW_OUTPUT_CAP);
    expect(capture(text)).toEqual({ output: text, truncated: false });
  });

  test("lines after a failure are kept with it", () => {
    const { output } = capture(at([[650_000, "TypeError: x is undefined\n    at run (src/a.ts:42:7)\n    at main (src/b.ts:9:1)"]]));
    expect(output).toContain("TypeError: x is undefined\n    at run (src/a.ts:42:7)\n    at main (src/b.ts:9:1)");
  });

  test("a flood of one repeated failure leaves room for a later one", () => {
    const { output } = capture(`${filler(500_000)}\n${"error: retrying\n".repeat(20_000)}error: UNIQUE\n${filler(500_000)}`);
    expect(output).toContain("error: UNIQUE");
  });

  test("text that collapses below the limit is not repeated or cut", () => {
    const { output } = capture(`first\n${"progress\r".repeat(150_000)}last\n`);
    expect(output.match(/last/g)).toHaveLength(1);
  });

  test("emoji at a cut stay valid text", () => {
    const { output } = capture("a" + "😀".repeat(400_000));
    expect(output.isWellFormed()).toBe(true);
  });
});
