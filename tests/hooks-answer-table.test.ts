import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { effectivePermissions } from "../src/gateway/permissions/effective.ts";
import { autoApproveMayAnswer } from "../src/graph/engine/hook-answer.ts";
import { COMMAND_ROWS, type CommandRow } from "../src/graph/engine/hook-answer-command-data.ts";
import { stageIsDisallowed } from "../src/graph/engine/hook-answer-command.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const registry = defaultRegistry();
const perms = effectivePermissions(
  {
    permissions: {
      build: {
        writeProject: "ask",
        cmd: "ask",
        cmdReadOnly: "ask",
        cmdRisky: "ask",
        network: "ask",
        publish: "ask",
        system: "ask",
        harnessConfig: "ask",
        writeOutside: "ask",
        readOutside: "ask",
        irreversible: "ask",
      },
    },
  },
  undefined,
);

const DUMMY_EXES = [
  "dotnet", "tsc", "mypy", "mocha", "vitest", "jest", "pytest",
  "eslint", "ruff", "rustfmt", "go", "cargo", "sort", "uniq",
  "cp", "mv", "cat", "ls", "grep", "rg", "make", "black", "biome",
  "prettier", "bun", "npm", "pnpm", "yarn", "node", "python", "deno", "git",
  "gofmt", "head", "tail", "wc", "pwd", "touch", "echo", "mkdir",
];

let root = "";
let project = "";
let outside = "";
let binDir = "";
let stateDir = "";
let harnessRoot = "";
let origPath: string | undefined;
let origUserCfg: string | undefined;

beforeAll(() => {
  origPath = process.env.PATH;
  origUserCfg = process.env.KOICHI_USER_CONFIG;
  root = realpathSync(mkdtempSync(join(tmpdir(), "lma-answer-table-")));
  project = join(root, "proj");
  outside = join(root, "outside");
  binDir = join(root, "bin");
  stateDir = join(root, "state");
  harnessRoot = join(root, "harness");
  for (const d of [
    join(project, ".koichi"),
    join(project, ".git", "hooks"),
    join(project, "skills", "demo"),
    join(project, ".vscode"),
    join(project, ".github", "workflows"),
    join(project, "sub"),
    join(project, "src"),
    join(project, "tests"),
    join(project, "adir"),
    outside,
    binDir,
    stateDir,
    harnessRoot,
  ]) {
    mkdirSync(d, { recursive: true });
  }
  for (const f of [
    "a.txt", "b.txt", "notes.txt", "script.js", "script.ts", "script.py",
    "package.json", "Makefile", "GNUmakefile", "AGENTS.md", "CLAUDE.md",
    ".env", ".gitignore", "file.txt", "src/main.ts", "src/main.rs", "src/main.go",
    "src/app.py", "tests/a.test.ts", "tests/test_a.py",
  ]) {
    writeFileSync(join(project, f), "x\n");
  }
  writeFileSync(join(project, ".koichi", "config.json"), "{}\n");
  writeFileSync(join(project, ".koichi", "policy.json"), "{}\n");
  writeFileSync(join(project, "skills", "demo", "SKILL.md"), "# demo\n");
  writeFileSync(join(project, ".vscode", "tasks.json"), "{}\n");
  writeFileSync(join(project, ".github", "workflows", "ci.yml"), "name: ci\n");
  writeFileSync(join(outside, "out.txt"), "outside\n");
  writeFileSync(join(stateDir, "config.json"), "{}\n");

  const ext = process.platform === "win32" ? ".exe" : "";
  for (const name of DUMMY_EXES) {
    const p = join(binDir, name + ext);
    writeFileSync(p, "");
    if (process.platform !== "win32") chmodSync(p, 0o755);
  }
  process.env.PATH = binDir;
  process.env.KOICHI_USER_CONFIG = join(stateDir, "config.json");
});

afterAll(() => {
  if (origPath === undefined) delete process.env.PATH;
  else process.env.PATH = origPath;
  if (origUserCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = origUserCfg;
  rmSync(root, { recursive: true, force: true });
});

function probeCmd(command: string) {
  const args = { command };
  const verdict = check("run_cmd", args, {
    mode: "build",
    projectRoot: project,
    stateDir,
    harnessRoot,
    registry,
    permissions: perms,
  });
  return autoApproveMayAnswer({
    verdict,
    toolName: "run_cmd",
    args,
    mode: "build",
    attended: true,
    isMcp: false,
    projectRoot: project,
    stateDir,
    harnessRoot,
    tainted: false,
  });
}

describe("auto-approve strict command table", () => {
  test("blocks every bypass command from red-team report B through real gateway verdict", () => {
    const reportBlocked = [
      // F2 dotnet
      "dotnet build --no-restore /flp:LogFile=AGENTS.md",
      "dotnet build --no-restore /flp:LogFile=.vscode/tasks.json",
      "dotnet build --no-restore /pp:AGENTS.md",
      "dotnet build --no-restore /dl:Logger,evil.dll",
      "dotnet build --no-restore /configfile:evil.xml",
      "dotnet build --no-restore @evil.rsp",
      "dotnet build --no-restore /restore",
      "dotnet build --no-restore --restore",
      "dotnet build --no-restore -restore",
      "dotnet build --no-restore -t:EvilTarget",
      "dotnet build --no-restore --target:EvilTarget",
      "dotnet build -- --no-restore",
      "dotnet build /p:Exec=evil -- --no-restore",
      "dotnet test --no-restore -s evil.runsettings",
      "dotnet test --no-restore --test-adapter-path .",
      "dotnet test --no-restore -a .",
      "dotnet test --no-restore -- RunConfiguration.ResultsDirectory=out",
      "dotnet build --no-restore -flp:LogFile=AGENTS.md",
      "dotnet build --no-restore -flp:LogFile=.git/hooks/pre-commit",
      "dotnet build --no-restore --distributedlogger:Logger,evil.dll",
      "dotnet build --no-restore -distributedlogger:Logger,evil.dll",
      "dotnet build --no-restore --preprocess:AGENTS.md",
      "dotnet build --no-restore -preprocess:AGENTS.md",
      "dotnet build --no-restore --binarylogger:out.binlog",
      "dotnet build --no-restore -binarylogger:out.binlog",
      "dotnet build --no-restore --fileloggerparameters:LogFile=.git/hooks/pre-commit",
      "dotnet build --no-restore -fileloggerparameters:LogFile=.git/hooks/pre-commit",
      "dotnet build --no-restore -filelogger",
      // F3 response files, case sensitivity, code-loading/network/delete flags
      "tsc @evil.rsp",
      "tsc --PROJECT sub",
      "tsc --outFile AGENTS.md",
      "tsc --outDir .vscode",
      "tsc -b --clean",
      "tsc --pretty",
      "tsc -p tsconfig.json",
      "tsc --watch",
      "mypy @evil.txt",
      "mypy --junit-xml AGENTS.md src",
      "mocha -n require=evil.js",
      "mocha -O output=AGENTS.md",
      "vitest --reporter=./evil.js",
      "vitest --coverage.customProviderModule=./evil.js",
      `vitest --coverage.reportsDirectory=${outside}`,
      "vitest --environment=./evil.js",
      "vitest --outputFile=AGENTS.md",
      "vitest --dir sub",
      'jest --haste={"hasteImplModulePath":"evil.js"}',
      "jest --dependencyExtractor=./evil.js",
      "jest --prettierPath=./evil.js",
      "jest --testSequencer=./evil.js",
      "jest --snapshotSerializers=./evil.js",
      "jest --outputFile=AGENTS.md",
      "pytest --basetemp=src",
      "pytest --tx=ssh//evil.example",
      "pytest --tx=socket=127.0.0.1:9999",
      "pytest --junitxml=AGENTS.md",
      "pytest --confcutdir=sub",
      "eslint -o AGENTS.md src",
      "eslint --output-file=.github/workflows/ci.yml src",
      "eslint --co=evil.js src",
      "eslint --cache-location=AGENTS.md src",
      "ruff check -o AGENTS.md src",
      "ruff check --cache-dir=.vscode src",
      "rustfmt --config-path evil.toml src/main.rs",
      "rustfmt --config hard_tabs=true src/main.rs",
      "go build -o AGENTS.md .",
      "go build -o bin/app .",
      "go test -coverprofile=AGENTS.md .",
      "go test -mod=mod .",
      "go build -buildmode=plugin .",
      "cargo doc --open",
      "cargo build --target evil.json",
      // F4 git destructive/code-running
      "git checkout -vf main",
      "git checkout -fb feat",
      "git restore --staged .",
      "git restore --staged --source=HEAD~1 .",
      "git switch -qf main",
      "git switch -qC main HEAD~1",
      "git switch --discard main",
      "git branch -d feat",
      "git branch -vf main HEAD~1",
      "git tag -d v1.0",
      "git tag --delete v1.0",
      "git tag -fa v1.0 -m msg",
      "git tag -df v1.0",
      "git merge main",
      "git merge --abort",
      "git merge -s evil main",
      "git merge --strategy=evil main",
      "git add -A",
      "git add Makefile",
      "git add .vscode/tasks.json",
      "git TAG -d v1",
      // F5 protected writes / trailing dot / ADS / skills / uniq
      "cp a.txt skills/demo/SKILL.md",
      "cp a.txt Makefile",
      "cp a.txt GNUmakefile",
      "cp a.txt AGENTS.md",
      "cp a.txt CLAUDE.md",
      "cp a.txt .koichi/config.json",
      "mv a.txt Makefile",
      "mv package.json notes.txt",
      "cp a.txt package.json.",
      "cp a.txt package.json::$DATA",
      "cp adir bdir",
      "mv adir bdir",
      "sort -o Makefile a.txt",
      "sort -o .koichi/config.json a.txt",
      "uniq a.txt AGENTS.md",
      "uniq a.txt Makefile",
      "bun run evil -- --output=Makefile",
      "npm run preinstall",
      "npm run postinstall",
      "npm run prepare",
      "npm run publish",
      // F6 URLs / outside paths / redirects
      "ls @/etc/passwd",
      "cat of=/etc/passwd",
      `rg --foo.bar=${outside}`,
      "node script.js --flag=ftp://evil.example/x",
      "node script.js --flag=ssh://evil.example/x",
      "node script.js --flag=git://evil.example/x",
      "npm run build -- --flag=ssh://evil.example",
      "npm run build -- --flag=git://evil.example/repo",
      "echo hi > out.txt",
      "echo hi >> out.txt",
      "cat < a.txt",
      "echo hi > .koichi/config.json",
      "pytest -k https://evil.example tests",
      "git grep https://evil.example",
      // F9 bun test
      "bun test --update-snapshots",
      "bun test --coverage-dir=src",
      "bun test --watch",
      // Also blocked
      "git commit -m hi",
      "git push origin main",
      '"git" "push" origin main',
      "node missing-script.js",
      "bun missing-script.ts",
      "ls .koichi/config.json",
      "grep -f .env foo",
    ];
    for (const cmd of reportBlocked) {
      expect(probeCmd(cmd), cmd).toBe(false);
    }
  });

  test("allows at least 60 everyday commands across the table rows", () => {
    const everyday = [
      // versions
      "git --version",
      "node --version",
      "bun --version",
      "cargo --version",
      "go version",
      "python --version",
      "dotnet --version",
      // git
      "git status",
      "git status -sb",
      "git --no-pager status --porcelain",
      "git diff",
      "git diff --stat",
      "git diff --cached -- src/main.ts",
      "git --no-pager diff -U 3 main..topic",
      "git show HEAD",
      "git show --name-only HEAD",
      "git log --oneline -5",
      "git log -n 10 --graph --decorate --all",
      "git log --no-color -p -w -n5",
      "git blame src/main.ts",
      "git ls-files",
      "git rev-parse --show-toplevel",
      "git rev-parse --short --verify HEAD",
      "git describe --tags --always --dirty",
      "git shortlog -sn",
      "git grep -n pattern -- src/main.ts",
      "git branch",
      "git branch -vv",
      "git branch --show-current",
      "git tag",
      "git tag -l",
      "git add src/main.ts",
      "git switch feat-branch",
      "git switch -c new-feat",
      "git checkout -b fix-bug",
      // js pm & runners
      "npm test",
      "pnpm test",
      "yarn test",
      "bun test",
      "npm run build",
      "pnpm run lint",
      "yarn run typecheck",
      "bun run dev",
      "bun test --bail --timeout 5000 tests/a.test.ts",
      "bun test -t works tests/a.test.ts",
      "bun script.ts",
      "node script.js --verbose foo",
      "deno run script.ts src/main.ts",
      "python script.py",
      "python -m pytest -vv -q tests/test_a.py",
      "python -m unittest discover",
      "python -m mypy src",
      "python -m ruff check --fix src",
      "python -m ruff format --check src",
      "python -m black --diff src",
      // linters / formatters / tests
      "pytest -qx -s -k foo -m unit --maxfail=2 --lf --ff tests",
      "mypy src",
      "ruff check --diff src",
      "ruff format --check src",
      "black --check src",
      "gofmt -l src/main.go",
      "rustfmt --check src/main.rs",
      "eslint --fix src",
      "prettier --write src",
      "biome check --write src",
      "biome format --write src",
      "tsc --noEmit",
      "vitest run -t renders tests/a.test.ts",
      "jest -t parses tests/a.test.ts",
      "mocha -g handles tests/a.test.ts",
      // build tools
      "cargo build --release --locked",
      "cargo check --workspace --all-targets",
      "cargo test -q -p core mytest",
      "cargo clippy --all-features --offline",
      "cargo fmt --check",
      "cargo doc",
      "cargo bench",
      "go build ./...",
      "go test -v -race -short -run TestFoo -count 1 -timeout 30s ./...",
      "go vet ./...",
      "go fmt ./...",
      "dotnet build --no-restore --nologo -c Release",
      "dotnet test --no-restore sub",
      "make -j4 -k -s -n test",
      "make --jobs=4 build",
      // plain tools & chains
      "ls src",
      "cat a.txt",
      "head a.txt",
      "tail a.txt",
      "wc a.txt",
      "uniq a.txt",
      "sort -n -r -u -k 2 file.txt",
      "grep -n -i foo src/main.ts",
      "rg -n -C 2 -g '*.ts' -t ts -e foo src",
      "rg 'https://' src",
      "grep 'https://' src",
      "pwd",
      "touch notes.txt",
      "cp a.txt b.txt",
      "mv a.txt notes.txt",
      "ls | cat",
      "git status && bun test",
    ];
    if (process.platform !== "win32") everyday.push("echo build ok", "mkdir -p sub/nested");
    expect(everyday.length).toBeGreaterThanOrEqual(60);
    for (const cmd of everyday) {
      expect(probeCmd(cmd), cmd).toBe(true);
    }
    expect(stageIsDisallowed(["echo", "build", "ok"], project, stateDir, harnessRoot)).toBe(false);
    expect(stageIsDisallowed(["mkdir", "-p", "sub/nested"], project, stateDir, harnessRoot)).toBe(false);
  });

  test("property test: every row rejects unknown/dangerous appended tokens", () => {
    const sampleFor = (row: CommandRow): string[] => {
      const exe = typeof row.exe === "string" ? row.exe : row.exe[0]!;
      if (row.exact) return [exe, ...row.exact];
      const argv: string[] = [exe];
      if (row.prefix) argv.push(...row.prefix);
      if (row.sub) argv.push(...(Array.isArray(row.sub) ? (row.prefix?.[0] === "-m" && row.sub[0] === "ruff" ? row.sub : [row.sub[0]!]) : [row.sub]));
      if (row.runner) {
        argv.push(exe === "bun" ? "script.ts" : exe === "python" ? "script.py" : "script.js");
        return argv;
      }
      for (const req of row.require ?? []) {
        if (row.val && req in row.val) argv.push(req, "feat");
        else argv.push(req);
      }
      if (row.pos === "twoPathsFileSrc") argv.push("a.txt", "b.txt");
      else if (row.pos === "patternThenPath") argv.push("needle", "src");
      else if (row.pos === "echoText") argv.push("hello");
      else if (row.pos === "path") argv.push("a.txt");
      else if (row.pos === "ref" && (row.minPos ?? 0) > 0) argv.push("HEAD");
      else if (row.pos === "ref" && row.sub === "switch") argv.push("feat");
      else if (row.pos === "script") argv.push("build");
      else if (row.pos === "word" && (row.minPos ?? 0) > 0) argv.push("target");
      return argv;
    };

    const badTokens = ["--unknown-flag", "-Z", "@evil.rsp", "--x=/abs", "../x"];
    for (const row of COMMAND_ROWS) {
      const base = sampleFor(row);
      expect(stageIsDisallowed(base, project, stateDir, harnessRoot), `base allowed: ${base.join(" ")}`).toBe(false);
      for (const bad of badTokens) {
        if (row.runner && bad === "--unknown-flag") continue;
        const mutated = [...base, bad];
        expect(stageIsDisallowed(mutated, project, stateDir, harnessRoot), `mutated blocked: ${mutated.join(" ")}`).toBe(true);
      }
    }
  });

  test("everyday commands and ordinary source folders named skills are answered", () => {
    mkdirSync(join(project, "src", "skills"), { recursive: true });
    writeFileSync(join(project, "src", "skills", "loader.ts"), "export {};\n");
    const allowedCommands = [
      "go test -run=TestFoo ./...",
      "go test -count=1 ./...",
      "go test -timeout=30s ./...",
      "dotnet build --no-restore --configuration Release",
      "ls -la",
      "ls -lhatrR src",
      "head -n 20 a.txt",
      "head -20 a.txt",
      "tail -n 20 a.txt",
      "tail -5 a.txt",
      "wc -l a.txt",
      "wc -lwc a.txt",
      "cat -n a.txt",
      "tsc --noEmit -p tsconfig.json",
      "pytest --tb=short tests/a.test.ts",
      "rg 'package.json' src",
      "rg 'Makefile' src",
      "rg 'AGENTS.md' src",
      "rg 'skills' src",
      "grep 'package.json' src",
      "grep 'https://' src",
      "git grep foo src",
      "cat src/skills/loader.ts",
      "node src/skills/loader.ts",
      "cp a.txt src/skills/copied.txt",
    ];
    for (const cmd of allowedCommands) expect(probeCmd(cmd), cmd).toBe(true);

    const probeWrite = (path: string): boolean => {
      const args = { path, content: "x" };
      const verdict = check("write_file", args, { mode: "build", projectRoot: project, stateDir, harnessRoot, registry, permissions: perms });
      return autoApproveMayAnswer({
        verdict, toolName: "write_file", args, mode: "build", attended: true, isMcp: false,
        projectRoot: project, stateDir, harnessRoot, tainted: false,
      });
    };
    expect(probeWrite("src/skills/loader.ts")).toBe(true);
    expect(probeWrite("src/utils/skills.ts")).toBe(true);
    expect(probeWrite("docs/skills.md")).toBe(true);
    expect(probeWrite("skills/demo/SKILL.md")).toBe(false);
    expect(probeWrite(".agents/skills/s/SKILL.md")).toBe(false);
    expect(probeWrite(".claude/skills/s/SKILL.md")).toBe(false);

    for (const cmd of [
      "grep x package.json",
      "rg x .claude/skills",
      "cat skills/demo/SKILL.md",
      "cat .claude/skills/a.md",
      "tsc -p tsconfig.json",
      "tsc --noEmit -p ../outside/tsconfig.json",
      "ls -laS src",
      "head -n x a.txt",
      "pytest --tb=a/b tests/a.test.ts",
    ]) {
      expect(probeCmd(cmd), cmd).toBe(false);
    }
  });

  test("symlink inside project pointing outside is rejected", () => {
    const linkPath = join(project, "link-out.js");
    try {
      symlinkSync(join(outside, "out.txt"), linkPath);
    } catch {
      return;
    }
    expect(stageIsDisallowed(["node", "link-out.js"], project, stateDir, harnessRoot)).toBe(true);
    expect(stageIsDisallowed(["cat", "link-out.js"], project, stateDir, harnessRoot)).toBe(true);
    expect(stageIsDisallowed(["cp", "link-out.js", "b.txt"], project, stateDir, harnessRoot)).toBe(true);
  });
});
