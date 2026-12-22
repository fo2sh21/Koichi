import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { commandNamesThirdParty } from "../src/context/ledger/tool-rules.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { inlineCodeOf } from "../src/tools/run_cmd/inline-code.ts";
import { parseCommand } from "../src/tools/run_cmd/parse.ts";
import { classifyStage, exeBaseOf } from "../src/tools/run_cmd/table.ts";

function parsedArgv(command: string): string[] {
  const parsed = parseCommand(command);
  if (!parsed.ok) throw new Error(`failed to parse: ${command}`);
  return parsed.chain.stages[0]!.argv;
}

test("ordinary single-dash words are not treated as inline-code flags", () => {
  const nonInline = [
    "node -version",
    "node -help",
    "bun -version",
    "bun -help",
    "node -check",
    "ruby -version",
    "ruby -help",
    "perl -version",
    "perl -help",
    "php -version",
    "lua -help",
  ];

  for (const command of nonInline) {
    const argv = parsedArgv(command);
    expect(inlineCodeOf(exeBaseOf(argv[0]!), argv.slice(1))).toBeNull();
    expect(commandNamesThirdParty(command)).toBe(false);
    expect(classifyStage(argv).runsProjectCode).toBe(false);
  }

  for (const command of ["node -r preload script.js", "ruby -r json app.rb"]) {
    const argv = parsedArgv(command);
    expect(inlineCodeOf(exeBaseOf(argv[0]!), argv.slice(1))).toBeNull();
    expect(commandNamesThirdParty(command)).toBe(false);
  }

  for (const command of [
    'node script.js -e "console.log(1)"',
    'bun src/runtime/cli.ts --state-dir other -e "console.log(1)"',
  ]) {
    const argv = parsedArgv(command);
    expect(inlineCodeOf(exeBaseOf(argv[0]!), argv.slice(1))).toBeNull();
    expect(commandNamesThirdParty(command)).toBe(false);
  }
});

test("real inline flags and clusters remain code across parsers", () => {
  const inline: Array<{ command: string; runsCode?: boolean }> = [
    { command: 'node -e "console.log(1)"', runsCode: true },
    { command: 'node -p "1 + 1"', runsCode: true },
    { command: 'node --title foo -e "console.log(1)"', runsCode: true },
    { command: 'node -pe "1 + 1"', runsCode: true },
    { command: 'node --eval="console.log(1)"', runsCode: true },
    { command: 'python3 -c "print(1)"', runsCode: true },
    { command: 'python3 -uic "print(1)"', runsCode: true },
    { command: 'python3 --check-hash-based-pycs always -c "print(1)"', runsCode: true },
    { command: 'python3 -ucprint(1)', runsCode: true },
    { command: 'deno eval "console.log(1)"', runsCode: true },
    { command: "ruby -ne 'puts $_'" },
    { command: "ruby -neputs(1)" },
    { command: "perl -ne 'print'" },
    { command: "perl -Eprint" },
    { command: 'php -r "echo 1;"' },
    { command: "lua -e 'print(1)'" },
    { command: "osascript -e 'return 1'" },
  ];

  for (const { command, runsCode } of inline) {
    const argv = parsedArgv(command);
    expect(inlineCodeOf(exeBaseOf(argv[0]!), argv.slice(1))).not.toBeNull();
    expect(commandNamesThirdParty(command)).toBe(true);
    if (runsCode !== undefined) {
      expect(classifyStage(argv).runsProjectCode).toBe(runsCode);
    }
  }
});

test("attached inline code is parsed for every interpreter and cluster", () => {
  const cases: Array<{ command: string; runsCode: boolean }> = [
    { command: 'node -e"console.log(1)"', runsCode: true },
    { command: 'bun -e"console.log(1)"', runsCode: true },
    { command: 'python3 -c"print(1)"', runsCode: true },
    { command: "perl -e'print 1'", runsCode: false },
    { command: "ruby -e'puts 1'", runsCode: false },
    { command: "php -r'echo 1;'", runsCode: false },
    { command: "lua -e'print(1)'", runsCode: false },
    { command: "osascript -e'return 1'", runsCode: false },
    { command: "perl -ne'print'", runsCode: false },
    { command: 'node -pe"1 + 1"', runsCode: true },
    { command: 'python3 -Bc"print(1)"', runsCode: true },
  ];
  for (const { command, runsCode } of cases) {
    const argv = parsedArgv(command);
    expect(inlineCodeOf(exeBaseOf(argv[0]!), argv.slice(1))).not.toBeNull();
    expect(commandNamesThirdParty(command)).toBe(true);
    expect(classifyStage(argv).runsProjectCode).toBe(runsCode);
  }
});

test("attached bun inline keystore access is denied by check", () => {
  const proj = mkdtempSync(join(tmpdir(), "rt9-inline-"));
  try {
    const ksCall = ["Bun", ".secrets", ".get('svc','acct')"].join("");
    const opts = {
      mode: "build" as const,
      projectRoot: proj,
      stateDir: join(proj, "state"),
      registry: createRegistry([runCmdTool]),
    };
    expect(check("run_cmd", { command: `bun -e"${ksCall}"` }, opts).verdict).toBe("deny");
  } finally {
    rmSync(proj, { recursive: true, force: true });
  }
});

test("node inline code after another option value is flagged by tool rules", () => {
  const command = 'node --title foo -e "console.log(1)"';
  expect(inlineCodeOf("node", parsedArgv(command).slice(1))).not.toBeNull();
  expect(commandNamesThirdParty(command)).toBe(true);
});
