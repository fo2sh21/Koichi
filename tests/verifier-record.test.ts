import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isTestCommand, parseTestCounts } from "../src/core/verifier-record/test-command.ts";
import { testSuiteFingerprint } from "../src/core/verifier-record/fingerprint.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("verifier record helpers", () => {
  test("isTestCommand", () => {
    for (const c of ["bun test", "bun test tests/a.test.ts", "cd x && bun test", "node --test", "npm test", "pnpm run test", "npx vitest run", "jest", "pytest -q", "python -m pytest", "cargo test", "go test ./...", "CI=1 bun test"]) {
      expect(isTestCommand(c)).toBe(true);
    }
    for (const c of ["bun run build", "echo test", "npm run lint", "cargo build", "go vet ./...", "bun --version"]) {
      expect(isTestCommand(c)).toBe(false);
    }
  });

  test("parseTestCounts per runner", () => {
    expect(parseTestCounts(" 12 pass\n 1 fail\n 40 expect() calls\nRan 13 tests across 2 files.")).toEqual({ passed: 12, failed: 1, total: 13 });
    expect(parseTestCounts("# tests 3\n# pass 2\n# fail 1\n# skipped 0\n")).toEqual({ passed: 2, failed: 1, total: 3 });
    expect(parseTestCounts(" Test Files  1 passed (1)\n      Tests  4 passed | 1 skipped (5)\n")).toEqual({ passed: 4, failed: 0, skipped: 1, total: 5 });
    expect(parseTestCounts("Test Suites: 1 passed, 1 total\nTests:       1 failed, 6 passed, 7 total\n")).toEqual({ passed: 6, failed: 1, total: 7 });
    expect(parseTestCounts("=========== 5 passed, 2 failed in 0.12s ===========")).toEqual({ passed: 5, failed: 2, total: 7 });
    expect(
      parseTestCounts("test result: ok. 3 passed; 0 failed; 1 ignored; 0 measured\n\ntest result: FAILED. 2 passed; 1 failed; 0 ignored;"),
    ).toEqual({ passed: 5, failed: 1, skipped: 1, total: 7 });
    expect(parseTestCounts("=== RUN   TestA\n--- PASS: TestA (0.00s)\n--- FAIL: TestB (0.00s)\nFAIL\n")).toEqual({ passed: 1, failed: 1, total: 2 });
    expect(parseTestCounts("hello world")).toBeNull();
  });

  test("fingerprint ignores unrelated files and changes with a test file", () => {
    const base = mkdtempSync(join(tmpdir(), "lma-vfp-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "tests"), { recursive: true });
    mkdirSync(stateDir);
    writeFileSync(join(root, "src", "a.ts"), "a");
    writeFileSync(join(root, "src", "a.test.ts"), "expect(1)");
    writeFileSync(join(root, "tests", "b.ts"), "expect(2)");
    const tree = () => snapshotWorkspace({ rootReal: root, stateDir, noCache: true }).treeRef;
    const f1 = testSuiteFingerprint(stateDir, tree());
    expect(f1.files.map((f) => f.path)).toEqual(["src/a.test.ts", "tests/b.ts"]);
    writeFileSync(join(root, "src", "a.ts"), "changed");
    expect(testSuiteFingerprint(stateDir, tree()).fingerprint).toBe(f1.fingerprint);
    writeFileSync(join(root, "tests", "b.ts"), "expect(3)");
    expect(testSuiteFingerprint(stateDir, tree()).fingerprint).not.toBe(f1.fingerprint);
  });
});
