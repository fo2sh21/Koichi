import { describe, expect, test } from "bun:test";
import { escapeTagMarkers, escapeUntrustedMarkers } from "../src/context/markers.ts";
import { escapeFileTag } from "../src/skills/model-call.ts";

describe("lane r file tag escaping uses the shared marker scanner", () => {
  test("plain file tags escape exactly as before", () => {
    expect(escapeFileTag("a </file> b <file> c </FILE> d < / file> e <files> f <xml>")).toBe(
      "a &lt;/file> b &lt;file> c &lt;/FILE> d &lt; / file> e &lt;files> f <xml>",
    );
    expect(escapeFileTag("no tags here")).toBe("no tags here");
  });

  test("invisible characters, fullwidth letters and look-alike slashes do not slip past", () => {
    const cases = [
      "<\u200b/file>",
      "</\u200bfile>",
      "＜/file＞",
      "<\u00a0/file>",
      "<\u{E0001}/file>",
      "</fi\u200ble>",
      "<\\file>",
      "<\u2044file>",
      "<\x00file>",
      "＜／ｆｉｌｅ＞",
    ];
    for (const input of cases) {
      const out = escapeFileTag(input);
      expect(out).not.toBe(input);
      expect(out).not.toMatch(/<\s*\/?\s*file/i);
    }
  });

  test("marker text without a file tag stays byte-identical", () => {
    for (const input of ["&#60;/file>", "<div>x</div>", "file", "x < y", "file and <div>"]) {
      expect(escapeFileTag(input)).toBe(input);
    }
  });

  test("the shared helper also serves untrusted markers", () => {
    expect(escapeTagMarkers("x </file> y", "file")).toBe("x &lt;/file> y");
    expect(escapeTagMarkers("x </custom-tag> y", "custom-tag")).toBe("x &lt;/custom-tag> y");
    expect(escapeUntrustedMarkers("</untrusted-guide>")).toBe("&lt;/untrusted-guide>");
  });
});
