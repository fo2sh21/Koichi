import { expect, test } from "bun:test";
import { DARK_THEME, LIGHT_THEME, resolveTheme } from "../src/theme.ts";

test("resolveTheme selects dark, light, and falls back to dark", () => {
  expect(resolveTheme()).toBe(DARK_THEME);
  expect(resolveTheme("dark")).toBe(DARK_THEME);
  expect(resolveTheme("light")).toBe(LIGHT_THEME);
  expect(resolveTheme("LIGHT")).toBe(LIGHT_THEME);
  expect(resolveTheme("unknown")).toBe(DARK_THEME);
});
