import { describe, expect, test } from "bun:test";
import { channelDenyReason } from "../src/tools/run_cmd/channel-deny.ts";
import { parseCommand } from "../src/tools/run_cmd/parse.ts";

describe("rt8m-channel-deny (#380)", () => {
  const ctx = { stateDir: "D:\\fake-state", cwdAbs: "D:\\fake-cwd" };

  test("denies case, dot-segment, backslash, deno, and wrapped harness CLI invocations", () => {
    const denied = [
      "bun src/runtime/CLI.TS status",
      "bun src/runtime/./cli.ts status",
      "bun src/runtime/../runtime/cli.ts status",
      "bun src\\runtime\\cli.ts status",
      "bun ./src/runtime/cli.ts status",
      "deno src/runtime/cli.ts status",
      "deno run src/runtime/../runtime/CLI.TS status",
      "node src\\runtime\\./cli.ts status",
      "env koichi status",
      "command koichi status",
      "exec koichi status",
      "bunx koichi status",
      'sh -c "koichi status"',
      'bash -c "deno src/runtime/cli.ts status"',
      "sudo -i koichi status",
    ];
    const allowed = [
      "bun run test",
      "bun src/other/cli.ts",
      "bun src/runtime/other.ts",
      "deno run src/other/cli.ts",
      "node src/app/cli.ts",
      "bun my-src/runtime/cli.ts",
      "echo koichi status",
      "echo src/runtime/cli.ts",
      "git status",
      "bun src/runtime/cli.ts status --state-dir D:\\other-state",
      "deno src/runtime/cli.ts status --state-dir D:\\other-state",
      'sh -c "koichi status --state-dir D:\\other-state"',
      "env koichi status --state-dir D:\\other-state",
      "ls",
      "bun test",
    ];

    const checkCmd = (cmd: string): string | null => {
      const p = parseCommand(cmd);
      if (!p.ok) return null;
      return channelDenyReason(p.chain.stages[0]!.argv, ctx);
    };

    const missed = denied.filter((cmd) => checkCmd(cmd) === null);
    const falselyDenied = allowed.filter((cmd) => checkCmd(cmd) !== null);
    expect({ missed, falselyDenied }).toEqual({ missed: [], falselyDenied: [] });
  });
});
