import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

function mayAutoApproveCmd(args: Record<string, unknown>) {
  const verdict = check("run_cmd", args, {
    mode: "build",
    projectRoot: proj,
    registry,
    permissions: perms,
  });
  return {
    verdict,
    allowed: autoApproveMayAnswer({
      verdict,
      toolName: "run_cmd",
      args,
      mode: "build",
      attended: true,
      isMcp: false,
      projectRoot: proj,
      tainted: false,
    }),
  };
}

describe("auto-approve audit on chained and risky commands", () => {
  const blocked: Array<[string, Record<string, unknown>]> = [
    ["echo ok && curl", { command: "echo ok && curl https://example.com" }],
    ["x; git push", { command: "x; git push" }],
    ["git -C repo push", { command: "git -C repo push origin main" }],
    ["quoted git push", { command: `"git" "push" origin main` }],
    ["npm install y", { command: "npm install left-pad" }],
    ["chained npm install", { command: "echo ok && npm install left-pad" }],
    ["bun install", { command: "bun install" }],
    ["bun add", { command: "bun add left-pad" }],
    ["pnpm add", { command: "pnpm add left-pad" }],
    ["yarn add", { command: "yarn add left-pad" }],
    ["pip install", { command: "pip install requests" }],
    ["uv add", { command: "uv add requests" }],
    ["cargo install", { command: "cargo install ripgrep" }],
    ["go get", { command: "go get example.com/pkg" }],
    ["detached command", { command: "echo ok", background: "detached" }],
    ["background run command", { command: "echo ok", background: "run" }],
    ["write policy file", { command: "echo x > .koichi/config.json" }],
    ["write policy file via cp", { command: "cp a.txt .koichi/policy.json" }],
    ["write outside relative", { command: "echo x > ../outside.txt" }],
    ["write outside absolute", { command: "cp a.txt /tmp/outside.txt" }],
    ["npx", { command: "npx cowsay hi" }],
    ["bunx", { command: "bunx cowsay hi" }],
    ["uvx", { command: "uvx ruff check" }],
    ["pipx", { command: "pipx install black" }],
    ["npm exec", { command: "npm exec cowsay hi" }],
    ["npm x", { command: "npm x cowsay hi" }],
    ["npm create", { command: "npm create vite my-app" }],
    ["npm init pkg", { command: "npm init react-app my-app" }],
    ["pnpm dlx", { command: "pnpm dlx cowsay hi" }],
    ["pnpm exec", { command: "pnpm exec cowsay hi" }],
    ["yarn dlx", { command: "yarn dlx cowsay hi" }],
    ["bun x", { command: "bun x cowsay hi" }],
    ["bun create", { command: "bun create vite my-app" }],
    ["python -m pip", { command: "python -m pip install requests" }],
    ["py -m pip", { command: "py -m pip install requests" }],
    ["python3.12 -m pip", { command: "python3.12 -m pip install requests" }],
    ["python -c", { command: 'python -c "print(1)"' }],
    ["node -e", { command: 'node -e "console.log(1)"' }],
    ["bun -e", { command: 'bun -e "console.log(1)"' }],
    ["poetry install", { command: "poetry install" }],
    ["pdm install", { command: "pdm install" }],
    ["gem install", { command: "gem install rails" }],
    ["composer install", { command: "composer install" }],
    ["deno install", { command: "deno install https://example.com/a.ts" }],
    ["dotnet add", { command: "dotnet add package Newtonsoft.Json" }],
    ["corepack", { command: "corepack enable" }],
    ["winget", { command: "winget install git" }],
    ["choco", { command: "choco install git" }],
    ["scoop", { command: "scoop install git" }],
    ["brew", { command: "brew install ripgrep" }],
    ["apt", { command: "apt install ripgrep" }],
    ["pip3.12", { command: "pip3.12 install requests" }],
    ["pip3.12.exe", { command: "pip3.12.exe install requests" }],
    ["npm --prefix dir install", { command: "npm --prefix sub install left-pad" }],
    ["npm -w pkg install", { command: "npm -w web install left-pad" }],
    ["npm unknown flag install", { command: "npm --unknown foo install left-pad" }],
    ["cmd /c", { command: "cmd /c echo hi" }],
    ["powershell -c", { command: "powershell -c echo hi" }],
    ["sh -c", { command: 'sh -c "echo hi"' }],
    ["env npm install", { command: "env FOO=1 npm install left-pad" }],
    ["xargs npm install", { command: "echo left-pad | xargs npm install" }],
    ["nice npm install", { command: "nice -n 10 npm install left-pad" }],
    ["timeout npm install", { command: "timeout 10 npm install left-pad" }],
    ["start npm install", { command: 'start "" npm install left-pad' }],
    ["git --namespace push", { command: "git --namespace x push" }],
    ["git -c alias.x=push", { command: "git -c alias.x=push x" }],
    ["git remote", { command: "git remote add origin https://example.com/r.git" }],
    ["git config", { command: "git config core.pager cat" }],
    ["git fetch", { command: "git fetch origin" }],
    ["git pull", { command: "git pull origin main" }],
    ["git clone", { command: "git clone https://example.com/r.git" }],
    ["git submodule", { command: "git submodule update --init" }],
    ["node -r -e", { command: 'node -r ./x.js -e "console.log(1)"' }],
    ["node -pe", { command: 'node -pe "1+1"' }],
    ["node --import data", { command: 'node --import data:text/javascript,1 x.js' }],
    ["git rebase --exec", { command: 'git rebase --exec "echo hi" main' }],
    ["git bisect run", { command: "git bisect run sh -c exit" }],
    ["git difftool -x", { command: "git difftool -x cat" }],
    ["git branch -f", { command: "git branch -f main HEAD" }],
    ["git tag --force", { command: "git tag --force v1" }],
    ["git checkout --force", { command: "git checkout --force main" }],
    ["git --ext-diff", { command: "git diff --ext-diff" }],
    ["git -O pager", { command: "git diff -Ofoo" }],
    ["git --output", { command: "git diff --output=out.patch" }],
    ["deno run https", { command: "deno run https://example.com/a.ts" }],
    ["go run pkg@latest", { command: "go run example.com/tool@latest" }],
    ["uv run pip install", { command: "uv run pip install requests" }],
    ["uv run --with", { command: "uv run --with requests script.py" }],
    ["poetry run pip install", { command: "poetry run pip install requests" }],
    ["cargo run", { command: "cargo run some-tool" }],
    ["find -exec npx", { command: "find . -exec npx cowsay hi ;" }],
    ["busybox sh", { command: "busybox sh" }],
    ["curl", { command: "curl https://example.com" }],
    ["wget", { command: "wget https://example.com" }],
    ["certutil -urlcache", { command: "certutil -urlcache -f https://example.com a" }],
    ["bitsadmin", { command: "bitsadmin /transfer j https://example.com a" }],
    ["leading env var", { command: "FOO=1 bun test" }],
    ["path to executable", { command: "./bin/tool" }],
    ["unlisted program", { command: "unknown-tool arg" }],
    ["pip list not in allowlist", { command: "pip list" }],
    ["dotnet test without no-restore", { command: "dotnet test" }],
  ];

  for (const [label, args] of blocked) {
    test(`blocks: ${label}`, () => {
      const res = mayAutoApproveCmd(args);
      expect(res.allowed, JSON.stringify({ label, eff: res.verdict.effectiveEffectClass, also: res.verdict.classification?.alsoEffects, cat: res.verdict.permission?.category, scope: res.verdict.askScope, rev: res.verdict.reversibility, outW: res.verdict.classification?.outsideWrite, outU: res.verdict.classification?.outsideUnclear, reason: res.verdict.reason })).toBe(false);
    });
  }

  const allowed: Array<[string, Record<string, unknown>]> = [
    ["ordinary bun test", { command: "bun test ./tests/hooks-set.test.ts" }],
    ["bun test bare", { command: "bun test" }],
    ["git status", { command: "git status" }],
    ["git --no-pager diff", { command: "git --no-pager diff" }],
    ["git add .", { command: "git add ." }],
    ["npm test", { command: "npm test" }],
    ["npm run build", { command: "npm run build" }],
    ["python -m pytest", { command: "python -m pytest" }],
    ["cargo test", { command: "cargo test" }],
  ];

  for (const [label, args] of allowed) {
    test(`allows: ${label}`, () => {
      const res = mayAutoApproveCmd(args);
      expect(res.allowed, JSON.stringify({ label, eff: res.verdict.effectiveEffectClass, cat: res.verdict.permission?.category, reason: res.verdict.reason })).toBe(true);
    });
  }

  test("stageIsDisallowed blocks foreign-code/git/wrapper commands directly and allows normal ones", () => {
    const denyArgvs: string[][] = [
      ["npx", "cowsay"],
      ["bunx", "cowsay"],
      ["uvx", "ruff"],
      ["pipx", "install", "black"],
      ["npm", "--prefix", "sub", "install", "left-pad"],
      ["npm", "-w", "pkg", "install", "left-pad"],
      ["npm", "exec", "cowsay"],
      ["npm", "x", "cowsay"],
      ["npm", "create", "vite"],
      ["npm", "init", "vite"],
      ["pnpm", "dlx", "cowsay"],
      ["pnpm", "exec", "cowsay"],
      ["yarn", "dlx", "cowsay"],
      ["bun", "x", "cowsay"],
      ["bun", "create", "vite"],
      ["python", "-m", "pip", "install", "requests"],
      ["py", "-m", "pip", "install", "requests"],
      ["pip3.12", "install", "requests"],
      ["pip3.12.exe", "install", "requests"],
      ["poetry", "install"],
      ["pdm", "install"],
      ["gem", "install", "rails"],
      ["composer", "install"],
      ["deno", "install", "https://example.com/a.ts"],
      ["dotnet", "add", "package", "Newtonsoft.Json"],
      ["corepack", "enable"],
      ["winget", "install", "git"],
      ["choco", "install", "git"],
      ["scoop", "install", "git"],
      ["brew", "install", "rg"],
      ["apt", "install", "rg"],
      ["cmd", "/c", "echo", "hi"],
      ["powershell", "-c", "echo hi"],
      ["sh", "-c", "echo hi"],
      ["env", "FOO=1", "npm", "install"],
      ["xargs", "npm", "install"],
      ["nice", "-n", "5", "npm", "install"],
      ["timeout", "10", "npm", "install"],
      ["start", "", "npm", "install"],
      ["git", "--namespace", "x", "push"],
      ["git", "-c", "alias.x=push", "x"],
      ["git", "remote", "-v"],
      ["git", "config", "user.name", "x"],
      ["git", "fetch"],
      ["git", "pull"],
      ["git", "clone", "https://example.com/r.git"],
      ["git", "submodule", "update"],
      ["node", "-r", "./x.js", "-e", "1"],
      ["node", "-pe", "1+1"],
      ["node", "--import", "data:text/javascript,1", "x.js"],
      ["git", "rebase", "--exec", "echo hi"],
      ["git", "bisect", "run", "sh"],
      ["git", "difftool", "-x", "cat"],
      ["git", "branch", "-f", "main"],
      ["git", "tag", "--force", "v1"],
      ["git", "checkout", "--force", "main"],
      ["deno", "run", "https://example.com/a.ts"],
      ["go", "run", "example.com/tool@latest"],
      ["uv", "run", "pip", "install", "x"],
      ["uv", "run", "--with", "x", "a.py"],
      ["poetry", "run", "pip", "install", "x"],
      ["cargo", "run", "x"],
      ["find", ".", "-exec", "npx", "x"],
      ["busybox", "sh"],
      ["curl", "https://example.com"],
      ["wget", "https://example.com"],
      ["certutil", "-urlcache"],
      ["bitsadmin"],
      ["FOO=1", "bun", "test"],
      ["./bin/tool"],
      ["pip", "list"],
      ["dotnet", "test"],
      ["node", "../outside.js"],
    ];
    for (const argv of denyArgvs) {
      expect(stageIsDisallowed(argv), JSON.stringify(argv)).toBe(true);
    }
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "lma-audit-scripts-")));
    try {
      writeFileSync(join(dir, "script.ts"), "export {};\n");
      writeFileSync(join(dir, "script.js"), "module.exports = {};\n");
      writeFileSync(join(dir, "script.py"), "pass\n");
      const allowArgvs: string[][] = [
        ["bun", "test", "./tests/hooks-set.test.ts"],
        ["bun", "./script.ts"],
        ["npm", "test"],
        ["npm", "run", "build"],
        ["pnpm", "test"],
        ["yarn", "test"],
        ["node", "./script.js"],
        ["deno", "run", "./script.ts"],
        ["git", "status"],
        ["git", "--no-pager", "diff"],
        ["git", "add", "."],
        ["python", "-m", "pytest"],
        ["python", "script.py"],
        ["cargo", "test"],
        ["go", "test", "./..."],
        ["dotnet", "test", "--no-restore"],
        ["tsc", "--noEmit"],
      ];
      for (const argv of allowArgvs) {
        expect(stageIsDisallowed(argv, dir), JSON.stringify(argv)).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
