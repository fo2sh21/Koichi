import { describe, test, expect } from "bun:test";
import { resolve } from "node:path";
import { containedIn } from "../src/tools/contracts.ts";

describe("containedIn", () => {
  test("dot-dot segments rejected after resolve normalization", () => {
    expect(containedIn("D:\\proj", resolve("D:\\proj\\..\\evil"))).toBe(false);
  });

  test("drive-root project root contains its files", () => {
    expect(containedIn("D:\\", "D:\\foo")).toBe(true);
  });

  test("sibling prefix does not match", () => {
    expect(containedIn("D:\\proj", "D:\\proj2\\x")).toBe(false);
  });

  test("in-root nesting matches", () => {
    expect(containedIn("D:\\proj", "D:\\proj\\sub\\f.txt")).toBe(true);
  });
});
