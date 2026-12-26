import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { runCmdWriteTargetDetails } from "../src/tools/run_cmd/write-targets.ts";

const root = resolve("redirect-root");

function targets(command: string): string[] {
  return runCmdWriteTargetDetails({ command }, root).map((target) => target.path);
}

describe("redirects inside a wrapped shell", () => {
  const cases: [string, string[]][] = [
    ['bash -c "echo a > AGENTS.md"', ["AGENTS.md"]],
    ['sh -c "echo a>>AGENTS.md"', ["AGENTS.md"]],
    ['sh -c "> AGENTS.md"', ["AGENTS.md"]],
    ['sh -c "ls &> all.txt"', ["all.txt"]],
    ['sh -c "echo a >| x.txt"', ["x.txt"]],
    ['sh -c "cat < in > out"', ["out"]],
    ['sh -c "cd sub && echo a > b 2>&1"', ["sub/b"]],
    ['sh -c "(cd sub; echo a > c)"', ["sub/c"]],
    ["sh -c 'echo hi > \"my file\"'", ["my file"]],
    ["sh -c \"bash -c 'echo a > n.txt'\"", ["n.txt"]],
    ['sh -c "echo a\ncp x AGENTS.md"', ["AGENTS.md"]],
    ['cmd /c "echo a> AGENTS.md"', ["AGENTS.md"]],
    ["powershell -c \"'x' > AGENTS.md\"", ["AGENTS.md"]],
    ['sh -c "ls 2>/dev/null"', []],
    ["sh -c 'echo \"a > b\"'", []],
  ];
  for (const [command, expected] of cases) {
    test(JSON.stringify(command), () => {
      expect(targets(command)).toEqual(expected.map((path) => join(root, path)));
    });
  }

  test("a redirect into a skill folder is self_config, into a plain file opaque", () => {
    const effect = (command: string) => classifyCommand(command, { projectRoot: root }).effectClass;
    expect(effect('bash -c "echo a > .agents/skills/x/SKILL.md"')).toBe("self_config");
    expect(effect('bash -c "echo a > notes.txt"')).toBe("opaque");
  });
});
