import { describe, expect, test } from "bun:test";
import { isCompiled } from "./compiled.ts";

describe("isCompiled", () => {
  test("false when running from source (no build define)", () => {
    expect(isCompiled()).toBe(false);
  });
});
