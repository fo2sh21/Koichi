import { expect, test } from "bun:test";
import { classify } from "./compare.ts";

const win = (tokens: number) => ({ success: true, tokensIn: tokens });
const lose = (tokens: number) => ({ success: false, tokensIn: tokens });

test("higher median success helps, lower hurts", () => {
  expect(classify([win(100), lose(100)], [win(100), win(100)])).toBe("helped");
  expect(classify([win(100), win(100)], [win(100), lose(100)])).toBe("hurt");
});

test("equal success compares tokens beyond 15 percent", () => {
  expect(classify([win(100), win(100)], [win(100), win(60)])).toBe("helped");
  expect(classify([win(100), win(100)], [win(100), win(200)])).toBe("hurt");
  expect(classify([win(100), win(100)], [win(100), win(90)])).toBe("same");
  expect(classify([win(100), win(100)], [win(100), win(110)])).toBe("same");
});

test("empty sides are same", () => {
  expect(classify([], [win(1)])).toBe("same");
  expect(classify([win(1)], [])).toBe("same");
});
