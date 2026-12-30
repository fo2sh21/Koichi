import { describe, expect, test } from "bun:test";
import { check } from "../src/gateway/chain.ts";
import { effectivePermissions } from "../src/gateway/permissions/effective.ts";
import { autoApproveMayAnswer } from "../src/graph/engine/hook-answer.ts";
import { stageIsDisallowed } from "../src/graph/engine/hook-answer-command.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const registry = defaultRegistry();
const perms = effectivePermissions(
  {
    permissions: {
      build: {
        cmd: "ask",
        cmdReadOnly: "ask",
        cmdRisky: "ask",
        network: "ask",
        publish: "ask",
        system: "ask",
        harnessConfig: "ask",
        writeOutside: "ask",
        readOutside: "ask",
      },
    },
  },
  undefined,
);
const proj = process.cwd();

function mayAutoApproveCmd(command: string) {
  const args = { command };
  const verdict = check("run_cmd", args, { mode: "build", projectRoot: proj, registry, permissions: perms });
  return autoApproveMayAnswer({
    verdict,
    toolName: "run_cmd",
    args,
    mode: "build",
    attended: true,
    isMcp: false,
    projectRoot: proj,
    tainted: false,
  });
}

const denied: string[][] = [
  ["make", "--eval=X", "t"],
  ["make", "--eval", "X", "t"],
  ["make", "SHELL=calc"],
  ["make", "CFLAGS=-O2", "test"],
  ["make", "-f", "calc.mk", "t"],
  ["make", "-fcalc.mk", "t"],
  ["make", "-C", "sub", "t"],
  ["make", "-Csub", "t"],
  ["make", "-Iinc", "t"],
  ["go", "test", "-exec", "calc"],
  ["go", "test", "-exec=calc"],
  ["go", "test", "--exec=calc"],
  ["go", "build", "-toolexec", "calc"],
  ["go", "build", "-toolexec=calc"],
  ["go", "vet", "-vettool=./x"],
  ["go", "build", "-C", "sub"],
  ["go", "build", "-Csub"],
  ["go", "build", "-modfile", "x.mod"],
  ["go", "build", "-overlay=overlay.json"],
  ["rg", "--pre", "calc", "foo"],
  ["rg", "--pre=calc", "foo"],
  ["rg", "--hostname-bin", "calc", "foo"],
  ["rg", "--hostname-bin=calc", "foo"],
  ["rg", "-z", "foo"],
  ["rg", "--search-zip", "foo"],
  ["sort", "--compress-program=calc", "f"],
  ["sort", "--compress-program", "calc", "f"],
  ["sort", "--compress-prog=calc", "f"],
  ["cargo", "build", "--config", "x"],
  ["cargo", "test", "--config=x"],
  ["cargo", "test", "--conf=x"],
  ["cargo", "build", "--manifest-path", "../outside/Cargo.toml"],
  ["cargo", "+nightly", "test"],
  ["cargo", "build", "-Zunstable-options"],
  ["npm", "test", "--prefix", "sub"],
  ["npm", "run", "build", "--prefix=sub"],
  ["npm", "run", "test", "--script-shell=calc"],
  ["npm", "run", "test", "--node-options=x"],
  ["npm", "run", "test", "--silent"],
  ["pnpm", "run", "build", "-C", "sub"],
  ["pnpm", "run", "test", "--cwd", "sub"],
  ["yarn", "run", "test", "--cwd=sub"],
  ["bun", "run", "test", "--cwd", "sub"],
  ["bun", "test", "--preload", "./x.ts"],
  ["bun", "test", "--config", "x"],
  ["bun", "test", "-c", "x"],
  ["mocha", "--require", "./x.js", "tests"],
  ["mocha", "-r", "./x.js", "tests"],
  ["mocha", "-r./x.js", "tests"],
  ["mocha", "--config", "x", "tests"],
  ["mocha", "--reporter", "./x.js", "tests"],
  ["mocha", "--node-option", "--import=x", "tests"],
  ["jest", "--config", "x"],
  ["jest", "-c", "x"],
  ["jest", "--setupFiles", "./x.js"],
  ["jest", "--setupFilesAfterEnv", "./x.js"],
  ["jest", "--globalSetup", "./x.js"],
  ["jest", "--rootDir", "../x"],
  ["jest", "--require", "./x.js"],
  ["vitest", "--config", "x"],
  ["vitest", "-c", "x"],
  ["vitest", "--root", "../x"],
  ["vitest", "--rootdir", "../x"],
  ["vitest", "--globalSetup", "./x.js"],
  ["vitest", "--workspace", "../x"],
  ["vitest", "--setupFiles", "./x.js"],
  ["eslint", "--config", "x", "src"],
  ["eslint", "-c", "x", "src"],
  ["eslint", "--rulesdir", "./rules", "src"],
  ["eslint", "--resolve-plugins-relative-to", "./x", "src"],
  ["eslint", "--plugin", "./x", "src"],
  ["eslint", "--parser", "./x", "src"],
  ["eslint", "--format", "./formatter.js", "src"],
  ["eslint", "-f", "./formatter.js", "src"],
  ["prettier", "--config", "x", "src"],
  ["prettier", "--plugin", "./x.js", "src"],
  ["prettier", "--plugin-search-dir", "./x", "src"],
  ["prettier", "--require", "./x.js", "src"],
  ["prettier", "--config=../x", "src"],
  ["pytest", "-p", "calc", "tests"],
  ["pytest", "-pcalc", "tests"],
  ["pytest", "-o", "addopts=x", "tests"],
  ["pytest", "--override-ini", "addopts=x"],
  ["pytest", "-c", "x.ini"],
  ["pytest", "--config-file", "x.ini"],
  ["pytest", "--rootdir", "../x"],
  ["pytest", "-qp", "calc"],
  ["mypy", "--config-file", "x.ini", "src"],
  ["mypy", "--config-file=x.ini"],
  ["mypy", "--python-executable", "./x", "src"],
  ["mypy", "--install-types", "src"],
  ["ruff", "check", "--config", "x.toml", "src"],
  ["ruff", "check", "--config=x.toml"],
  ["ruff", "--config", "x.toml"],
  ["ruff", "check", "-c", "x.toml"],
  ["ruff", "format", "--config", "x"],
  ["biome", "check", "--config-path", "x.json"],
  ["biome", "check", "--config-path=x.json"],
  ["biome", "--config", "x.json"],
  ["biome", "check", "-c", "x.json"],
  ["biome", "check", "--plugin", "./x.js"],
  ["tsc", "-p", "../outside/tsconfig.json"],
  ["tsc", "--project", "../outside/tsconfig.json"],
  ["tsc", "--project=../outside"],
  ["tsc", "-p/abs/outside/tsconfig.json"],
  ["tsc", "-b", "../outside"],
  ["tsc", "--build", "../outside"],
  ["dotnet", "build", "--no-restore", "-p:RunCommand=calc"],
  ["dotnet", "build", "--no-restore", "/p:RunCommand=calc"],
  ["dotnet", "test", "--no-restore", "-p:RunCommand=calc"],
  ["dotnet", "test", "--no-restore", "-logger:calc"],
  ["dotnet", "test", "--no-restore", "/logger:calc"],
  ["dotnet", "test", "--no-restore", "--logger", "calc"],
  ["dotnet", "test", "--no-restore", "--settings", "x.runsettings"],
  ["python", "-m", "pytest", "-p", "calc"],
  ["python", "-m", "pytest", "-o", "addopts=x"],
  ["python", "-m", "pytest", "--rootdir", "../x"],
  ["python", "-m", "mypy", "--config-file", "x"],
  ["python", "-m", "ruff", "check", "--config", "x"],
  ["python", "-m", "black", "--config", "x"],
  ["py", "-m", "ruff", "check", "-c", "x"],
  ["git", "grep", "--open-files-in-pag=calc"],
  ["git", "grep", "--op=calc"],
  ["git", "diff", "--ou=out.txt"],
  ["git", "grep", "-nOcalc"],
  ["git", "grep", "-nO", "calc"],
  ["git", "diff", "--out=calc"],
  ["git", "branch", "--forc", "main"],
];

const allowed: string[][] = [
  ["make", "test"],
  ["make", "-j4", "test"],
  ["make", "-j", "4", "test"],
  ["make", "-n", "test"],
  ["go", "test", "./..."],
  ["go", "test", "-run", "Foo", "-v", "./..."],
  ["go", "build", "-o", "bin/app", "./cmd/app"],
  ["go", "test", "-count=1", "./..."],
  ["rg", "-n", "foo", "src"],
  ["rg", "-i", "--hidden", "foo", "src"],
  ["rg", "-g", "*.ts", "foo", "src"],
  ["rg", "-e", "foo", "src"],
  ["sort", "file"],
  ["sort", "-k", "1,1", "-n", "file"],
  ["sort", "-r", "file"],
  ["sort", "--reverse", "file"],
  ["cargo", "test", "-q"],
  ["cargo", "test"],
  ["cargo", "build", "--release"],
  ["cargo", "check", "--workspace"],
  ["npm", "test"],
  ["npm", "run", "build"],
  ["npm", "run", "test", "--", "--watch=false"],
  ["npm", "--silent", "test"],
  ["pnpm", "test"],
  ["yarn", "run", "test", "--", "--watch"],
  ["bun", "run", "build"],
  ["bun", "test", "./tests/hooks-set.test.ts"],
  ["bun", "test", "--watch", "./x.test.ts"],
  ["mocha", "tests"],
  ["mocha", "--reporter", "spec", "tests"],
  ["mocha", "-R", "json", "tests"],
  ["mocha", "--grep", "foo", "tests"],
  ["jest", "--runInBand", "tests/foo.test.ts"],
  ["jest", "--coverage"],
  ["jest", "-t", "name"],
  ["vitest", "run", "tests/foo.test.ts"],
  ["vitest", "run", "--coverage"],
  ["vitest", "-t", "name"],
  ["eslint", "src", "--fix"],
  ["eslint", "."],
  ["eslint", "--max-warnings", "0", "src"],
  ["eslint", "-f", "json", "src"],
  ["eslint", "--format=stylish", "src"],
  ["prettier", "--write", "src"],
  ["prettier", "-c", "."],
  ["prettier", "--check", "src"],
  ["prettier", "--config-precedence", "cli-override", "src"],
  ["pytest", "-q", "tests"],
  ["pytest", "-k", "foo", "tests"],
  ["pytest", "-rp", "tests"],
  ["pytest", "--import-mode=importlib", "tests"],
  ["mypy", "src"],
  ["mypy", "-m", "pkg"],
  ["mypy", "--strict", "src"],
  ["ruff", "check", "src"],
  ["ruff", "check", "--fix", "src"],
  ["ruff", "format", "."],
  ["ruff", "check", "--select", "E,F", "src"],
  ["biome", "check", "src"],
  ["biome", "format", "--write", "src"],
  ["biome", "lint", "src"],
  ["tsc", "--noEmit"],
  ["tsc", "-p", "tsconfig.json"],
  ["tsc", "--project=tsconfig.json"],
  ["tsc"],
  ["tsc", "-p", "."],
  ["dotnet", "build", "--no-restore"],
  ["dotnet", "test", "--no-restore"],
  ["python", "-m", "pytest", "-q", "tests"],
  ["python", "-m", "mypy", "src"],
  ["python", "-m", "ruff", "check", "src"],
  ["python", "-m", "unittest", "discover"],
  ["python", "-m", "black", "."],
  ["git", "status"],
  ["git", "diff", "--stat"],
  ["git", "log", "--oneline", "-5"],
  ["git", "grep", "-n", "-e", "-O", "pattern"],
  ["git", "branch", "--force-with-lease"],
  ["git", "commit", "-m", "x"],
];

const everyday = [
  "npm test",
  "npm run build",
  "npm run test -- --watch=false",
  "cargo test -q",
  "python -m pytest -q tests",
  "bun test",
  "git status",
  "git diff --stat",
  "git log --oneline -5",
];

describe("auto-approve command allow-list blocks code-loading forms", () => {
  for (const argv of denied) {
    test(`denies ${argv.join(" ")}`, () => {
      expect(stageIsDisallowed(argv), JSON.stringify(argv)).toBe(true);
    });
  }

  for (const argv of allowed) {
    test(`allows ${argv.join(" ")}`, () => {
      expect(stageIsDisallowed(argv), JSON.stringify(argv)).toBe(false);
    });
  }

  test("refuses tsc project outside the project root", () => {
    expect(stageIsDisallowed(["tsc", "-p", "../outside/tsconfig.json"], "/repo/project")).toBe(true);
    expect(stageIsDisallowed(["tsc", "-p", "tsconfig.json"], "/repo/project")).toBe(false);
    expect(stageIsDisallowed(["tsc", "-p", "/repo/project/tsconfig.json"], "/repo/project")).toBe(false);
  });

  test("refuses arguments that may leave the project and keeps ones that stay inside", () => {
    const leaves = [
      "sort -o ../x f", "sort -o../x f", "go build -o C:/other/a.exe", "go test -coverprofile ../x", "cargo build --target-dir ../o",
      "pytest --junitxml=../x", "pytest --basetemp=/tmp/x", "pytest ..", "black ../other", "tsc --outDir ../o", "eslint -oC:/other/x src",
      "cp a src/../../x", "cat ~/.ssh/id_rsa", "cat $HOME/x", "cat %USERPROFILE%/x", "mv a \\\\host\\share",
    ];
    for (const c of leaves) expect(stageIsDisallowed(c.split(" "), "C:/repo/project"), c).toBe(true);
    const stays = ["go test ./...", "git diff main..topic", "git log main...topic", "rg -n foo$ src", "cat C:/repo/project/a.txt", "sort -o out.txt a.txt", "tsc --outDir=C:/repo/project/dist"];
    if (process.platform === "win32") for (const c of stays) expect(stageIsDisallowed(c.split(" "), "C:/repo/project"), c).toBe(false);
    expect(stageIsDisallowed(["cat", "/repo/project/a.txt"], "/repo/project")).toBe(false);
    expect(stageIsDisallowed(["cat", "/repo/other/a.txt"], "/repo/project")).toBe(true);
  });

  for (const command of everyday) {
    test(`everyday command still auto-approves: ${command}`, () => {
      expect(mayAutoApproveCmd(command), command).toBe(true);
    });
  }
});
