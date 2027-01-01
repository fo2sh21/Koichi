import { describe, expect, test } from "bun:test";
import { parseJsonc } from "../src/config/jsonc.ts";

describe("parseJsonc", () => {
  test("strips comments outside strings only", () => {
    expect(parseJsonc('{"a":"//x","b":"/*y*/"} // tail')).toEqual({ a: "//x", b: "/*y*/" });
  });

  test("handles escaped quotes inside strings", () => {
    expect(parseJsonc('{"a":"q\\"//"}')).toEqual({ a: 'q"//' });
  });

  test("removes trailing commas before } and ]", () => {
    expect(parseJsonc('{"a":[1,2,],}')).toEqual({ a: [1, 2] });
  });

  test("an unterminated block comment throws", () => {
    expect(() => parseJsonc('{"a":1 /* x')).toThrow();
  });

  test("strips a leading UTF-8 byte order mark", () => {
    expect(parseJsonc('\uFEFF{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonc('\uFEFF // note\n{"a":"\uFEFFkeep"}')).toEqual({ a: "\uFEFFkeep" });
  });
});
