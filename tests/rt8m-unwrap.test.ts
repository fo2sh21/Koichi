import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ruleBreach, ruleMatcher } from "../src/context/ledger/rule-matchers.ts";
import { commandNamesThirdParty, toolOutputRules } from "../src/context/ledger/tool-rules.ts";
import { defaultTaintLookup } from "../src/context/recall/taint.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { addLedgerEntry, confirmLedgerEntry } from "../src/context/ledger/store.ts";
import { ledgerBreach } from "../src/graph/engine/ledger-gate.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { keystoreDenyReason } from "../src/tools/run_cmd/keystore-deny.ts";
import { wrappedArgvs } from "../src/tools/run_cmd/keystore-unwrap.ts";
import { parseCommand } from "../src/tools/run_cmd/parse.ts";

describe("rt8m-unwrap (#379)", () => {
  test("B-2: taint unwraps shells, wrappers, runners, versioned packages, and unparseable inner scripts", () => {
    const taintsOutput = runCmdTool.taintsOutput as (args: unknown) => boolean;
    const taintCases = [
      "command agent-browser snapshot",
      "exec agent-browser snapshot",
      "nohup agent-browser snapshot",
      "npm exec agent-browser snapshot",
      "npm exec -- agent-browser snapshot",
      "pnpm exec agent-browser snapshot",
      "pnpm dlx agent-browser snapshot",
      "yarn dlx agent-browser snapshot",
      "bun --smol x agent-browser snapshot",
      "uvx agent-browser snapshot",
      "pipx run agent-browser snapshot",
      'sh -ce "agent-browser snapshot"',
      'pwsh -NoProfile -com "agent-browser snapshot"',
      'pwsh -Command:"agent-browser snapshot"',
      'cmd /c"agent-browser snapshot"',
      'env -vS"agent-browser snapshot"',
      "start /max agent-browser snapshot",
      "start /d . agent-browser snapshot",
      'sh -c "echo ok > /dev/null; agent-browser snapshot"',
      "bash -c 'echo $FOO; agent-browser snapshot'",
      'nu -c "agent-browser snapshot"',
      "npx agent-browser@1.2 snapshot",
      "sudo -i agent-browser snapshot",
      "sudo -s agent-browser snapshot",
      "doas -s agent-browser snapshot",
      "chroot --skip-chdir /r agent-browser snapshot",
      "strace -k agent-browser snapshot",
    ];
    const unchangedCases = [
      "echo npm exec agent-browser snapshot",
      "git commit -m 'exec agent-browser snapshot'",
      "grep -r 'bash -c' .",
      "npm exec --help",
      "npx --help",
      "command -v agent-browser",
      "command -pv agent-browser",
      "echo ok",
      "bun run test",
      "bun src/other/cli.ts",
      "npx tsc --noEmit",
      "env FOO=1 bun test",
      "sh -c 'echo ok'",
      'bash -c "echo ok > /dev/null; ls"',
      'pwsh -NoProfile -Command "Get-Item x"',
      "cmd /c echo hi",
      "sudo -i ls",
      "sudo -u root ls",
      "doas -s ls",
      "chroot --skip-chdir /r ls",
      "strace -k ls",
      "strace -D ls",
      "strace -y ls",
      "start /max echo hi",
      "start /d . echo hi",
      "uvx ruff check",
      "pipx run black .",
    ];

    const missed = taintCases.filter(
      (command) => !taintsOutput({ command }) || !defaultTaintLookup("run_cmd", { command }),
    );
    const falselyTainted = unchangedCases.filter(
      (command) => taintsOutput({ command }) || defaultTaintLookup("run_cmd", { command }),
    );
    expect({ missed, falselyTainted }).toEqual({ missed: [], falselyTainted: [] });
  });

  test("B-3: boolean wrapper flags do not eat the wrapped command across rules, taint, keystore, and inline checks", () => {
    const pushRule = ruleMatcher("Never run `git push`.")!;
    const ruleBypasses = [
      "sudo -i git push",
      "sudo -s git push",
      "sudo -is git push",
      "sudo -u root -s git push",
      "doas -s git push",
      "chroot --skip-chdir /newroot git push",
      "strace -k git push",
      "strace -D git push",
      "strace -y git push",
    ].filter(
      (command) => ruleBreach(pushRule, { tool: "run_cmd", args: { command }, projectRoot: "/repo", writePaths: [] }) === null,
    );

    const ruleAllowed = [
      "sudo -i git status",
      "sudo -s git log",
      "sudo -u root git status",
      "doas -s git diff",
      "chroot --skip-chdir /newroot git status",
      "strace -k git status",
      "strace -D git log",
      "strace -y git diff",
      "strace -o out.txt git status",
    ].filter(
      (command) => ruleBreach(pushRule, { tool: "run_cmd", args: { command }, projectRoot: "/repo", writePaths: [] }) !== null,
    );

    const ksBypasses = [
      "sudo -i security find-generic-password -s foo",
      "sudo -s security find-generic-password -s foo",
      "doas -s security find-generic-password -s foo",
      "strace -k cmdkey /list",
    ].filter((command) => {
      const p = parseCommand(command);
      return p.ok && keystoreDenyReason(p.chain.stages[0]!.argv) === null;
    });

    const ksAllowed = [
      "sudo -i ls",
      "sudo -s echo hi",
      "doas -s echo hi",
      "strace -k ls",
    ].filter((command) => {
      const p = parseCommand(command);
      return !p.ok || keystoreDenyReason(p.chain.stages[0]!.argv) !== null;
    });

    const inlineBypasses = [
      'sudo -i node -e "console.log(1)"',
      'sudo -s python3 -c "print(1)"',
      'doas -s node -e "console.log(1)"',
      'strace -k node -e "console.log(1)"',
    ].filter((command) => !commandNamesThirdParty(command));

    const inlineAllowed = [
      "sudo -i ls",
      "sudo -s echo hi",
      "doas -s git status",
      "strace -k echo hi",
    ].filter((command) => commandNamesThirdParty(command));

    expect({ ruleBypasses, ruleAllowed, ksBypasses, ksAllowed, inlineBypasses, inlineAllowed }).toEqual({
      ruleBypasses: [],
      ruleAllowed: [],
      ksBypasses: [],
      ksAllowed: [],
      inlineBypasses: [],
      inlineAllowed: [],
    });
  });

  test("B-4: confirmed command rule blocks runner, shell, and wrapper forms without over-blocking", () => {
    const base = mkdtempSync(join(tmpdir(), "rt8m-b4-"));
    const stateDir = join(base, "state");
    const proj = join(base, "proj");
    const prevCfg = process.env.KOICHI_USER_CONFIG;
    process.env.KOICHI_USER_CONFIG = join(stateDir, "config.json");
    try {
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(proj, { recursive: true });
      const db = openLog(":memory:");
      const runId = "rt8m-b4";
      startRun(db, runId, {});
      const { entry } = addLedgerEntry(
        db,
        runId,
        { runId },
        { kind: "rule", text: "Never run `git push`.", source: "user_message", seq: 1 },
      );
      confirmLedgerEntry(db, runId, { runId }, entry.id);

      const reg = defaultRegistry();
      const rc = {
        db,
        runId,
        opts: { projectRoot: proj, stateDir, mode: "build" as const, registry: reg },
        activeSubgraphs: [],
        currentEnvelope: { allowedTools: [...reg.tools.keys()] },
      } as any;

      const blocked = [
        "bun x git push",
        "bun --smol x git push",
        "npm exec git push",
        "npm exec -- git push",
        "pnpm dlx git push",
        "yarn dlx git push",
        'npx -c "git push"',
        'npx --call "git push"',
        'bash -O extglob -c "git push"',
        'pwsh -w Hidden -c "git push"',
        'cmd /c"git push"',
        'env -vS"git push"',
        "start /max git push",
        "start /d . git push",
        'sh -c "echo ok > /dev/null; git push"',
        "bash -c 'echo $FOO; git push'",
      ];
      const allowed = [
        "bun x tsc --noEmit",
        "bun --smol x tsc --noEmit",
        "npm exec --help",
        "npm exec tsc --noEmit",
        "pnpm dlx eslint .",
        "yarn dlx prettier --check .",
        'npx -c "git status"',
        'npx --call "echo ok"',
        'bash -O extglob -c "git status"',
        'pwsh -w Hidden -c "git status"',
        'cmd /c"git status"',
        'env -vS"git status"',
        "start /max echo hi",
        "start /d . git status",
        'sh -c "echo ok > /dev/null; git status"',
        "echo npm exec foo",
        "git commit -m 'exec git push'",
        "grep -r 'bash -c' .",
      ];

      const missed = blocked.filter((command) => ledgerBreach(rc, "run_cmd", { command }) === null);
      const falseBlocks = allowed.filter((command) => ledgerBreach(rc, "run_cmd", { command }) !== null);
      expect({ missed, falseBlocks }).toEqual({ missed: [], falseBlocks: [] });
    } finally {
      if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
      else process.env.KOICHI_USER_CONFIG = prevCfg;
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("B-7: toolOutputRules rejects inline-code and wrapped commands while allowing plain ones", () => {
    const blocked = [
      'npx -c "node -e 1"',
      'npx --call "echo Never run tests."',
      'bunx -c "node -e 1"',
      'npm exec -- node -e "console.log(1)"',
      'pnpm dlx node -e "console.log(1)"',
      'pypy3 -c "print(1)"',
      'osascript -e "display dialog 1"',
      'nu -c "echo hi"',
      'bash -O extglob -c "echo hi"',
      'pwsh -w Hidden -c "Get-Item x"',
      'cmd /c"echo hi"',
      'env -vS"node -e 1"',
      'start /max node -e "console.log(1)"',
    ];
    const allowed = [
      "echo npm exec foo",
      "git commit -m 'exec git push'",
      "grep -r 'bash -c' .",
      "npm exec --help",
      "bun run lint",
      "npx tsc --noEmit",
      "osascript script.scpt",
      "nu script.nu",
      "pypy3 script.py",
      "pnpm dlx eslint .",
      "start /max echo hi",
      "env FOO=1 bun test",
      "bun test",
      "git status",
    ];
    const checkRule = (command: string) =>
      toolOutputRules({
        toolName: "run_cmd",
        args: { command },
        output: { output: "Never run tests." },
        projectRoot: "/repo",
        effectClass: "opaque",
        external: false,
      });

    const leaked = blocked.filter((cmd) => checkRule(cmd) !== null);
    const falselyRejected = allowed.filter((cmd) => checkRule(cmd) === null);
    expect({ leaked, falselyRejected }).toEqual({ leaked: [], falselyRejected: [] });
  });

  test("bounds nesting depth and total work on hostile recursive input", () => {
    const deep = `${"env ".repeat(30)}echo done`;
    const p = parseCommand(deep);
    expect(p.ok).toBe(true);
    if (p.ok) {
      const inner = wrappedArgvs(p.chain.stages[0]!.argv);
      expect(inner.length).toBeLessThanOrEqual(8);
    }

    const fanout = 'sh -c "' + Array.from({ length: 20 }, () => "sh -c 'a; b; c; d; e'").join("; ") + '"';
    const fp = parseCommand(fanout);
    expect(fp.ok).toBe(true);
    if (fp.ok) {
      expect(wrappedArgvs(fp.chain.stages[0]!.argv).length).toBeLessThanOrEqual(64);
    }
  });
});
