import { describe, test, expect } from "bun:test";
import { commentViolations } from "../scripts/scan-clean.ts";

describe("comment rule guard", () => {
  test("flags plan tags and banners in comments, not in code or strings", () => {
    const text = [
      "// fixes #12d",
      "/** see M1.2 */",
      " * per decisions 2026-11-17",
      "// ---------- section ----------",
      'const label = "#25 audit"; // why: the gateway pins this string',
      "const re = /-----BEGIN/;",
    ].join("\n");
    expect(commentViolations("src/x.ts", text).map((v) => v.split(":")[1])).toEqual(["1", "2", "3", "4"]);
    expect(commentViolations("docs/x.ts", text)).toEqual([]);
    expect(commentViolations("src/x.md", text)).toEqual([]);
  });
});
