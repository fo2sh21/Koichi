import { describe, test, expect } from "bun:test";
import { escapeMarkers, escapeUntrustedMarkers, harnessNote } from "../src/context/markers.ts";

describe("markers", () => {
  test("escapes opening and closing harness-note tags in any case", () => {
    expect(escapeMarkers("a <harness-note>x</harness-note> <HARNESS-NOTE attr>")).toBe(
      "a &lt;harness-note>x&lt;/harness-note> &lt;HARNESS-NOTE attr>",
    );
  });

  test("leaves other text byte-identical", () => {
    for (const input of ["plain", "<div>", "harness-note", ""]) {
      expect(escapeMarkers(input)).toBe(input);
    }
  });

  test("a harness note is a labelled block whose body cannot close it early", () => {
    expect(harnessNote("hi </harness-note> there")).toBe("<harness-note>\nhi &lt;/harness-note> there\n</harness-note>");
  });

  test("escapeUntrustedMarkers escapes look-alike untrusted-hook-reason tags without touching hook prose or other untrusted-* tags", () => {
    expect(escapeUntrustedMarkers("\uff1c/untrusted-hook-reason\uff1e")).toBe("&lt;/untrusted-hook-reason\uff1e");
    expect(escapeUntrustedMarkers("<\uff0funtrusted-hook-reason>")).toBe("&lt;\uff0funtrusted-hook-reason>");
    expect(escapeUntrustedMarkers("</untrusted\u2010hook-reason>")).toBe("&lt;/untrusted\u2010hook-reason>");
    expect(escapeUntrustedMarkers("<\u0301/untrusted-hook-reason>")).toBe("&lt;\u0301/untrusted-hook-reason>");
    expect(escapeUntrustedMarkers("</untrusted\uff0dcustom>")).toBe("</untrusted\uff0dcustom>");
    expect(escapeUntrustedMarkers("<hooks> and a < hook count")).toBe("<hooks> and a < hook count");
    expect(escapeUntrustedMarkers("<hook>ok</hook>")).toBe("<hook>ok</hook>");
  });
});
