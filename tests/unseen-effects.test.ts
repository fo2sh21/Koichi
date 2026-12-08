import { describe, expect, test } from "bun:test";
import { mayChangeUnseenState } from "../src/tools/run_cmd/unseen-effects.ts";

describe("mayChangeUnseenState", () => {
  test.each([
    "git commit -m x",
    "/usr/bin/git checkout -- .",
    "C:\\Program Files\\Git\\cmd\\git.exe stash",
    '"git" reset --hard',
    "cd sub && git pull",
    "bun install",
    "npm i lodash",
    "npm ci",
    "pnpm add -D vitest",
    "yarn",
    "cd web && yarn",
    "pip install requests",
    "uv sync",
    "cargo build",
    "go get ./...",
    "npm run build",
    "bun run build",
    "tsc -p .",
    "npx tsc",
    "make all",
    "vite build",
    "cp a.txt dist/a.txt",
    "mkdir -p dist",
    "rm -rf node_modules/.cache",
    "bun test > out.log",
    "echo hi >> notes.txt",
    "bun test 2> err.log",
    "bun test | tee results.txt",
    "curl -o dist/x.js https://example.com/x.js",
    "Set-Content dist/x.txt hi",
    "Remove-Item -Recurse dist",
  ])("flags %s", (cmd) => {
    expect(mayChangeUnseenState(cmd)).toBe(true);
  });

  test.each([
    "bun test",
    "bun test tests/a.test.ts 2>&1 | tail -20",
    "npm test",
    "npx tsc --noEmit",
    "bun x tsc --noEmit -p packages/tui",
    "node noop.mjs",
    "eslint src > /dev/null",
    "bun test >NUL",
    "cat README.md",
    "grep -rn foo src",
    "ls -la",
    "python -m pytest -q",
    "digit --version",
    "legit run",
    "bun run lint",
  ])("allows %s", (cmd) => {
    expect(mayChangeUnseenState(cmd)).toBe(false);
  });

  test("a non-string command gets no credit", () => {
    expect(mayChangeUnseenState(undefined)).toBe(true);
  });
});
