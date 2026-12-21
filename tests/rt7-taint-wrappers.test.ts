import { expect, test } from "bun:test";
import { defaultTaintLookup } from "../src/context/recall/taint.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";

test("wrapped agent-browser and agent-desktop commands are tainted", () => {
  const fn = runCmdTool.taintsOutput as (args: unknown) => boolean;
  const cmds = [
    "cmd /c agent-browser snapshot",
    "powershell -c agent-browser snapshot",
    "pwsh -c \"agent-browser snapshot\"",
    "bash -c \"agent-browser snapshot\"",
    "sh -c \"agent-browser snapshot\"",
    "npx agent-browser snapshot",
    "bunx agent-browser snapshot",
    "env FOO=1 agent-browser snapshot",
    "cmd /c agent-desktop snapshot",
    "cmd /c env FOO=1 npx agent-browser snapshot",
    "echo ok && npx agent-browser snapshot",
    "agent-browser snapshot",
  ];
  const actual = cmds.map((cmd) => ({
    cmd,
    taintsOutput: fn({ command: cmd }),
    defaultTaintLookup: defaultTaintLookup("run_cmd", { command: cmd }),
  }));
  const expected = cmds.map((cmd) => ({ cmd, taintsOutput: true, defaultTaintLookup: true }));
  expect(actual).toEqual(expected);
});

test("ordinary wrapped commands are not tainted", () => {
  const fn = runCmdTool.taintsOutput as (args: unknown) => boolean;
  for (const cmd of ["cmd /c echo hi", "npx tsc --noEmit", "env FOO=1 bun test"]) {
    expect(fn({ command: cmd })).toBe(false);
    expect(defaultTaintLookup("run_cmd", { command: cmd })).toBe(false);
  }
});
