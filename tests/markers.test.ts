import { describe, test, expect } from "bun:test";
import { escapeMarkers, harnessNote } from "../src/context/markers.ts";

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
});
