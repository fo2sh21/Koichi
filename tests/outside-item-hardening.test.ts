import { expect, test } from "bun:test";
import { fillReferences } from "../src/outside/item.ts";

test("fillReferences ignores inherited object properties", () => {
  expect(() => fillReferences("${toString}", {})).toThrow("toString is not set");
  expect(() => fillReferences("${constructor}", {})).toThrow("constructor is not set");
  expect(fillReferences("${toString}", { toString: "ok" })).toBe("ok");
});
