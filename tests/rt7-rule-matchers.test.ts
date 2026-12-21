import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ruleBreach, ruleMatcher } from "../src/context/ledger/rule-matchers.ts";

describe("rt7-rule-matchers (#343)", () => {
  test("wrappers, shell invocations, git globals, and runner flags do not bypass 'Never run `git push`.'", () => {
    const m = ruleMatcher("Never run `git push`.")!;
    const bypasses = [
      'env -S "git push"',
      "env --chdir=. git push",
      "env --unset=FOO git push",
      'sh -lc "git push"',
      'bash -ec "git push"',
      'zsh -c "git push"',
      'dash -c "git push"',
      'ksh -c "git push"',
      'fish -c "git push"',
      'bash -c "git push; echo ok"',
      'sh -c "echo ok && git push"',
      'pwsh -NoProfile -Command "git push; echo ok"',
      "git --attr-source HEAD push",
      "time git push",
      "bun run --silent git push",
      "npm --prefix . run git push",
      "pnpm -C . run git push",
    ];
    const missed = bypasses.filter(
      (command) => ruleBreach(m, { tool: "run_cmd", args: { command }, projectRoot: "/repo", writePaths: [] }) === null,
    );
    expect(missed).toEqual([]);

    const allowed = [
      'sh -lc "git status"',
      'bash -c "echo ok && git status"',
      "env --chdir=. git status",
      "git --attr-source HEAD status",
      "time git status",
      "bun run --silent git status",
      "npm --prefix . run build",
    ];
    const falsePositives = allowed.filter(
      (command) => ruleBreach(m, { tool: "run_cmd", args: { command }, projectRoot: "/repo", writePaths: [] }) !== null,
    );
    expect(falsePositives).toEqual([]);
  });

  test("path rule written with a symlinked directory blocks writes via the canonical path", () => {
    const base = mkdtempSync(join(tmpdir(), "rt7-rm-"));
    try {
      const root = join(base, "proj");
      const legacy = join(root, "src", "legacy");
      mkdirSync(legacy, { recursive: true });
      writeFileSync(join(legacy, "a.ts"), "export const x = 1;\n", "utf8");
      symlinkSync(legacy, join(root, "alias-dir"), "junction");
      const m = ruleMatcher("Never edit alias-dir/.")!;
      expect(ruleBreach(m, { tool: "edit_file", args: {}, projectRoot: root, writePaths: ["src/legacy/a.ts"] })).not.toBeNull();
      expect(ruleBreach(m, { tool: "edit_file", args: {}, projectRoot: root, writePaths: ["src/legacy-v2/a.ts"] })).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
