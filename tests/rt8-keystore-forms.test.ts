import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { keystoreDenyReason } from "../src/tools/run_cmd/keystore-deny.ts";
import { parseCommand } from "../src/tools/run_cmd/parse.ts";

const ksCall = ["Bun", ".secrets", ".get('svc','acct')"].join("");

function withProj(fn: (proj: string, stateDir: string) => void): void {
  const base = mkdtempSync(join(tmpdir(), "rt8-b5-"));
  const stateDir = join(base, "state");
  const proj = join(base, "proj");
  const prevCfg = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_USER_CONFIG = join(stateDir, "config.json");
  try {
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(proj, "run"), { recursive: true });
    mkdirSync(join(proj, "docs"), { recursive: true });
    writeFileSync(join(proj, "safe.js"), "console.log('ok');\n", "utf8");
    writeFileSync(join(proj, "evil.js"), `console.log(${ksCall});\n`, "utf8");
    writeFileSync(join(proj, "preload.js"), "const keyring = 1;\n", "utf8");
    writeFileSync(join(proj, "build.js"), "console.log('build');\n", "utf8");
    writeFileSync(join(proj, "docs", "keychain.md"), "mentions keyring in docs\n", "utf8");
    writeFileSync(join(proj, "conf.ini"), "keyring = true\n", "utf8");
    writeFileSync(join(proj, "run", "clean.js"), "console.log('clean');\n", "utf8");
    fn(proj, stateDir);
  } finally {
    if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = prevCfg;
    rmSync(base, { recursive: true, force: true });
  }
}

function missedCommands(commands: string[], proj: string): string[] {
  return commands.filter((command) => {
    const p = parseCommand(command);
    return p.ok && keystoreDenyReason(p.chain.stages[0]!.argv, proj) === null;
  });
}

test("B-5: inline-code and script keystore reads are denied in default build mode", () => {
  withProj((proj, stateDir) => {
    const reg = defaultRegistry();
    const liveAllowed = [
      `bun --print "${ksCall}"`,
      `node --print="${ksCall}"`,
      "node -r ./safe.js evil.js",
      "bun run evil.js",
    ].filter((command) => {
      const v = check("run_cmd", { command }, { registry: reg, mode: "build", projectRoot: proj, stateDir });
      return v.verdict === "allow";
    });

    const ksMissed = missedCommands(
      [
        `python3 -uc "import keyring; print(1)"`,
        `deno --allow-all eval "${ksCall}"`,
        `ruby -ne "puts keyring"`,
        `perl -ne "print keyring"`,
        `php -r "echo keyring;"`,
        `lua -e "print(keyring)"`,
      ],
      proj,
    );

    expect({ liveAllowed, ksMissed }).toEqual({ liveAllowed: [], ksMissed: [] });
  });
});

test("inline-code forms in combined flags, attached code, and flags before eval/run are denied", () => {
  withProj((proj) => {
    const missed = missedCommands(
      [
        `node --print "${ksCall}"`,
        `node --print="${ksCall}"`,
        `node -pe "${ksCall}"`,
        `bun -pe "${ksCall}"`,
        `python3 -Bc "import keyring; print(1)"`,
        `python3 -Ic "import keyring; print(1)"`,
        `python3 -uc "import keyring; print(1)"`,
        `deno --config cfg.json eval "${ksCall}"`,
        `deno --allow-all eval "${ksCall}"`,
        `ruby -pe "puts keyring"`,
        `ruby -lne "puts keyring"`,
        `perl -pe "print keyring"`,
        `perl -lne "print keyring"`,
        `perl -E "say keyring"`,
        `php -r "echo keyring;"`,
        `lua -e "print(keyring)"`,
      ],
      proj,
    );
    const missedArgv = [
      ["python3", "-ucimport keyring"],
      ["ruby", "-necode keyring"],
      ["perl", "-Eprint keyring"],
      ["php", "-recho keyring;"],
      ["lua", "-eprint(keyring)"],
    ].filter((argv) => keystoreDenyReason(argv, proj) === null);
    expect({ missed, missedArgv }).toEqual({ missed: [], missedArgv: [] });
  });
});

test("all script candidates are scanned and nearby commands stay allowed", () => {
  withProj((proj) => {
    const denied = [
      ["node", "-r", "./safe.js", "evil.js"],
      ["node", "--require", "./safe.js", "evil.js"],
      ["node", "--require=./safe.js", "evil.js"],
      ["node", "--import", "./safe.js", "evil.js"],
      ["node", "--loader", "./safe.js", "evil.js"],
      ["bun", "--preload", "./safe.js", "evil.js"],
      ["bun", "--preload=./safe.js", "evil.js"],
      ["bun", "run", "evil.js"],
      ["deno", "run", "evil.js"],
      ["node", "evil.js"],
      ["bun", "test", "evil.js"],
      ["deno", "test", "evil.js"],
      ["node", "inspect", "evil.js"],
      ["node", "--disable-warning", "X", "evil.js"],
      ["bun", "--filter", "x", "run", "evil.js"],
      ["node", "--disable-warning", "X", "-e", ksCall],
      ["bun", "--define", "A:1", "-e", ksCall],
      ["ruby", "-W", "-e", "puts keyring"],
      ["perl", "-F", "-e", "print keyring"],
      ["perl", "-COI", "-e", "print keyring"],
    ].filter((argv) => keystoreDenyReason(argv, proj) === null);
    const allowed = [
      ["node", "build.js", "docs/keychain.md"],
      ["python", "-m", "pytest", "-c", "conf.ini"],
      ["python3", "-m", "pytest", "-c", "conf.ini"],
      ["bun", "run", "test"],
      ["node", "--print", "1+1"],
      ["perl", "-ne", "print"],
      ["php", "-v"],
      ["bun", "run", "run/clean.js"],
      ["node", "run/clean.js"],
      ["node", "run"],
      ["node", "build.js", "-e", "keyring"],
    ].filter((argv) => keystoreDenyReason(argv, proj) !== null);
    expect({ denied, allowed }).toEqual({ denied: [], allowed: [] });
  });
});

test("parseCommand routes for the still-allowed forms are not denied", () => {
  withProj((proj, stateDir) => {
    const reg = defaultRegistry();
    const commands = [
      "node build.js docs/keychain.md",
      "python -m pytest -c conf.ini",
      "bun run test",
      'node --print "1+1"',
      'perl -ne "print"',
      "bun run run/clean.js",
    ];
    const denied = commands.filter((command) => {
      const v = check("run_cmd", { command }, { registry: reg, mode: "build", projectRoot: proj, stateDir });
      return v.verdict === "deny";
    });
    expect(denied).toEqual([]);
  });
});
