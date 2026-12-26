import { describe, expect, test } from "bun:test";
import { globToRegExp, matchesGlob } from "../src/tools/search_common.ts";

describe("glob matching stays linear on hostile patterns", () => {
  test("many stars and ** against a long near-miss path finish quickly", () => {
    const cases: [string, string, string][] = [
      ["repeated **/ segments", "**/".repeat(64) + "b", "a/".repeat(500) + "c"],
      ["alternating **/x segments", "**/x".repeat(48) + "b", "x/".repeat(500) + "c"],
      ["mixed **/ and * segments", "**/*".repeat(48) + "b", "a/".repeat(300) + "c"],
      ["starry near-miss", "**/".repeat(32) + "*.ts" + "**/".repeat(32), "d/".repeat(400) + "file.js"],
    ];
    for (const [label, pattern, path] of cases) {
      const started = performance.now();
      const matched = matchesGlob(path, pattern);
      const viaRegex = globToRegExp(pattern).test(path);
      const elapsed = performance.now() - started;
      expect([label, matched, viaRegex]).toEqual([label, false, false]);
      expect([label, elapsed < 200]).toEqual([label, true]);
    }
  });
});

describe("ordinary glob results are unchanged", () => {
  test("matchesGlob table", () => {
    const cases: [string, string, boolean][] = [
      ["*.ts", "src/deep/a.ts", true],
      ["*.ts", "a.ts", true],
      ["*.ts", "src/a.md", false],
      ["lib/*.ts", "src/a.ts", false],
      ["lib/*.ts", "lib/a.ts", true],
      ["**/*.ts", "src/a.ts", true],
      ["**/*.ts", "a.ts", true],
      ["**/*.ts", "src/a.md", false],
      ["src/**", "src/a.ts", true],
      ["src/**", "src/deep/a.ts", true],
      ["src/**", "lib/a.ts", false],
      ["tests/**", "tests/a/b.py", true],
      ["tests/**", "src/tests/a.py", false],
      ["**/__tests__/**", "x/__tests__/a.ts", true],
      ["**/__tests__/**", "__tests__/a.ts", true],
      ["**/*.test.*", "src/a.test.ts", true],
      ["a?c", "abc", true],
      ["a?c", "a/c", false],
      ["a*b", "ab", true],
      ["a*b", "axxb", true],
      ["a*b", "a/b", false],
      ["**/b", "b", true],
      ["**/b", "a/b", true],
      ["**/b", "a/x/b", true],
      ["**/b", "a/x/bc", false],
      ["a/**/b", "a/b", true],
      ["a/**/b", "a/x/b", true],
      ["a/**/b", "a/x/y/b", true],
      ["a/**/b", "a/xb", false],
      ["a+b", "a+b", true],
      ["a+b", "aab", false],
      ["a.b", "a.b", true],
      ["a.b", "axb", false],
      ["[a]", "[a]", true],
      ["[a]", "a", false],
      ["(x)", "(x)", true],
      ["a$", "a$", true],
      ["a^", "a^", true],
      ["**", "anything/at/all", true],
      ["foo/bar", "foo/bar", true],
      ["foo/bar", "x/foo/bar", false],
      ["café/*.md", "café/é.md", true],
      ["café/*.md", "café/é.txt", false],
      ["**/", "a/b/", true],
      ["**/", "a/b", false],
      ["", "", true],
      ["", "a", false],
    ];
    for (const [glob, path, expected] of cases) {
      expect([glob, path, matchesGlob(path, glob)]).toEqual([glob, path, expected]);
    }
  });

  test("globToRegExp table", () => {
    const cases: [string, string, boolean][] = [
      ["*.ts", "a.ts", true],
      ["*.ts", "src/a.ts", false],
      ["**/*.ts", "src/deep/a.ts", true],
      ["src/**", "src/deep/a.ts", true],
      ["a/**/b", "a/b", true],
      ["a/**/b", "a/x/y/b", true],
      ["a/**/b", "a/xb", false],
      ["[a]", "[a]", true],
      ["[a]", "a", false],
    ];
    for (const [glob, path, expected] of cases) {
      expect([glob, path, globToRegExp(glob).test(path)]).toEqual([glob, path, expected]);
    }
  });
});
