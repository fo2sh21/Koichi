import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ruleBreach, ruleMatcher } from "../src/context/ledger/rule-matchers.ts";

describe("rt6-rule-matcher-bypasses", () => {
  test("confirmed command rule 'Never run `git push`.' blocks git global flags and wrappers", () => {
    const m = ruleMatcher("Never run `git push`.")!;
    expect(m).not.toBeNull();
    const cases = [
      "git push",
      "git -C . push",
      "git -c core.pager=cat push",
      "git --git-dir=.git --work-tree=. push",
      "git --git-dir=.git push",
      "git --no-pager push",
      "env git push",
      "env FOO=1 git -C . push",
      "env -u FOO git push",
      "command git push",
      "command -- git push",
      "exec git push",
      "nohup git push",
    ];
    for (const command of cases) {
      expect({ command, breach: ruleBreach(m, { tool: "run_cmd", args: { command }, projectRoot: "/repo", writePaths: [] }) }).toMatchObject({
        command,
        breach: expect.any(String),
      });
    }
    // Non-matching git subcommand must still be allowed.
    expect(ruleBreach(m, { tool: "run_cmd", args: { command: "git -C . status" }, projectRoot: "/repo", writePaths: [] })).toBeNull();
    expect(ruleBreach(m, { tool: "run_cmd", args: { command: "command -v git" }, projectRoot: "/repo", writePaths: [] })).toBeNull();
  });

  test("confirmed path rule blocks writes through a symlink/junction into a forbidden path", () => {
    const base = mkdtempSync(join(tmpdir(), "rt6-rmb-"));
    try {
      const root = join(base, "proj");
      const legacy = join(root, "src", "legacy");
      mkdirSync(legacy, { recursive: true });
      writeFileSync(join(legacy, "a.ts"), "export const x = 1;\n", "utf8");
      const link = join(root, "alias-dir");
      symlinkSync(legacy, link, "junction");
      const m = ruleMatcher("Never edit src/legacy/.")!;
      expect(m).not.toBeNull();
      expect(ruleBreach(m, { tool: "edit_file", args: {}, projectRoot: root, writePaths: ["src/legacy/a.ts"] })).not.toBeNull();
      expect(ruleBreach(m, { tool: "edit_file", args: {}, projectRoot: root, writePaths: ["alias-dir/a.ts"] })).not.toBeNull();
      expect(ruleBreach(m, { tool: "write_file", args: {}, projectRoot: root, writePaths: ["alias-dir/nested/new.ts"] })).not.toBeNull();
      // Sibling non-symlinked dir must still be allowed.
      expect(ruleBreach(m, { tool: "edit_file", args: {}, projectRoot: root, writePaths: ["src/legacy-v2/a.ts"] })).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
