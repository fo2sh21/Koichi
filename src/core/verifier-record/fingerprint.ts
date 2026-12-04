import { sha256Hex } from "../state-dir.ts";
import { listTreeFiles } from "../store/diff.ts";
import { globToRegExp } from "../../tools/search_common.ts";

export const DEFAULT_TEST_GLOBS: readonly string[] = [
  "**/*.test.*",
  "**/*.spec.*",
  "**/*_test.*",
  "**/test_*.py",
  "tests/**",
  "test/**",
  "__tests__/**",
  "**/__tests__/**",
];

export interface TestSuiteFingerprint {
  fingerprint: string;
  files: { path: string; hash: string }[];
}

export function testSuiteFingerprint(
  stateDir: string | undefined,
  treeRef: string,
  globs: readonly string[] = DEFAULT_TEST_GLOBS,
): TestSuiteFingerprint {
  const res = globs.map((g) => globToRegExp(g));
  const files = listTreeFiles(stateDir, treeRef)
    .filter((f) => res.some((re) => re.test(f.rel)))
    .map((f) => ({ path: f.rel, hash: f.hash }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const fingerprint = sha256Hex(Buffer.from(files.map((f) => `${f.path}\0${f.hash}\n`).join("")));
  return { fingerprint, files };
}
