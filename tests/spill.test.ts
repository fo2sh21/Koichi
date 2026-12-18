import { describe, expect, test } from "bun:test";
import { elide, spill } from "../src/context/spill.ts";

const numbered = (n: number, width = 40) => Array.from({ length: n }, (_, i) => `line ${i + 1} ${"x".repeat(width)}`).join("\n");

describe("elide", () => {
  test("keeps head, diagnostic lines and tail, with a timestamp-free banner", () => {
    const lines = numbered(400).split("\n");
    lines[100] = "ERROR: build failed at step 3";
    lines[200] = "warning: unused import";
    const out = elide(lines.join("\n"), "ref123");
    expect(out.split("\n")[0]!.startsWith("[output spilled: ")).toBe(true);
    expect(out).toContain("output was truncated");
    expect(out).toContain("line 1 ");
    expect(out).toContain("line 30 ");
    expect(out).toContain("ERROR: build failed at step 3");
    expect(out).toContain("warning: unused import");
    expect(out).toContain("line 376 ");
    expect(out).toContain("line 400 ");
    expect(out).not.toContain("line 31 ");
    expect(out).not.toContain("line 375 ");
    expect(out).toContain("[… 343 lines omitted …]");
    expect(elide(lines.join("\n"), "ref123")).toBe(out);
  });

  test("caps diagnostic lines at 60 and clips very long lines", () => {
    const lines: string[] = [];
    lines.push("y".repeat(2000));
    for (let i = 1; i <= 29; i++) lines.push(`ok ${i}`);
    for (let i = 30; i <= 274; i++) lines.push(`error ${i}`);
    for (let i = 275; i <= 299; i++) lines.push(`ok ${i}`);
    const out = elide(lines.join("\n"), "ref123");
    expect(out.split("\n").filter((l) => l.startsWith("error ")).length).toBe(60);
    expect(out.split("\n")[1]!.length).toBe(500 + " …[+1500 chars]".length);
  });

  test("spill keeps JSON valid and shrinks only the long string fields", () => {
    const out = spill(JSON.stringify({ content: numbered(400), bytesRead: 5, truncated: false }), "r9");
    const parsed = JSON.parse(out) as { content: string; bytesRead: number; truncated: boolean };
    expect(parsed.bytesRead).toBe(5);
    expect(parsed.truncated).toBe(false);
    expect(parsed.content.startsWith("[output spilled: ")).toBe(true);
    expect(parsed.content).toContain("output was truncated");
    expect(spill("plain " + numbered(400), "r9").startsWith("[output spilled: ")).toBe(true);
    expect(spill(JSON.stringify([numbered(400)]), "r9").startsWith("[output spilled: ")).toBe(true);
  });
});
