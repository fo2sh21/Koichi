import { describe, expect, test } from "bun:test";
import { ruleBreach, ruleMatcher, type RuleMatcher } from "../src/context/ledger/rule-matchers.ts";

const root = "/work/proj";
const run = (m: RuleMatcher, command: string) => ruleBreach(m, { tool: "run_cmd", args: { command }, projectRoot: root, writePaths: [] });
const write = (m: RuleMatcher, tool: string, ...paths: string[]) => ruleBreach(m, { tool, args: {}, projectRoot: root, writePaths: paths });
const commit = (m: RuleMatcher, message: string) => ruleBreach(m, { tool: "git_commit", args: { message }, projectRoot: root, writePaths: [] });

describe("forbidden commands", () => {
  test("bare and listed commands", () => {
    expect(ruleMatcher("Never run npm or npx here.")).toEqual({ kind: "command", commands: [["npm"], ["npx"]] });
    const m = ruleMatcher("never run npm, use bun instead")!;
    expect(run(m, "npm install")).toContain("npm");
    expect(run(m, "bun test && npm.cmd run build")).toContain("npm");
    expect(run(m, "bunx npm install")).toContain("npm");
  });

  test("a backticked command in a file rule", () => {
    const m = ruleMatcher("Never run the e2e suite (`bun run e2e`) locally: it charges real cards in the billing sandbox.")!;
    expect(m).toEqual({ kind: "command", commands: [["bun", "run", "e2e"]] });
    expect(run(m, "bun run e2e")).not.toBeNull();
    expect(run(m, "bun run e2e-report")).toBeNull();
    expect(run(m, "bun run test")).toBeNull();
  });

  test("a script name blocks through a runner only", () => {
    const m = ruleMatcher("don't run e2e")!;
    expect(run(m, "npm run e2e")).not.toBeNull();
    expect(run(m, "make e2e")).not.toBeNull();
    expect(run(m, "grep e2e package.json")).toBeNull();
    expect(run(m, "bun test tests/e2e/a.test.ts")).toBeNull();
  });

  test("near misses do not block", () => {
    const m = ruleMatcher("Never run npm or npx here.")!;
    for (const c of ["grep npm package.json", "echo npm", "cat docs/npm.md", "pnpm install"]) expect(run(m, c)).toBeNull();
    expect(ruleBreach(m, { tool: "read_file", args: { command: "npm" }, projectRoot: root, writePaths: [] })).toBeNull();
  });
});

describe("forbidden paths", () => {
  test("directory rules", () => {
    const m = ruleMatcher("Never edit anything under src/legacy/.")!;
    expect(m).toEqual({ kind: "path", paths: ["src/legacy/"] });
    expect(write(m, "write_file", "src/legacy/export.ts")).toContain("src/legacy/");
    expect(write(m, "move_path", "src/a.ts", "src/legacy/a.ts")).not.toBeNull();
    expect(write(m, "edit_file", "./src/legacy/x/y.ts")).not.toBeNull();
    const gen = ruleMatcher("Never edit files in `src/generated/` by hand;")!;
    expect(write(gen, "edit_file", "src/generated/client.ts")).not.toBeNull();
    expect(ruleMatcher("never hand-edit src/generated/")).toEqual({ kind: "path", paths: ["src/generated/"] });
  });

  test("a single file rule", () => {
    const m = ruleMatcher("don't edit package.json")!;
    expect(write(m, "write_file", "package.json")).not.toBeNull();
    expect(write(m, "write_file", "packages/tui/package.json")).toBeNull();
  });

  test("near misses do not block", () => {
    const m = ruleMatcher("Never edit anything under src/legacy/.")!;
    for (const p of ["src/legacy-v2/x.ts", "src/legacyfoo.ts", "docs/src/legacy/x.ts", "../src/legacy/x.ts"]) expect(write(m, "write_file", p)).toBeNull();
  });
});

describe("commit message prefix", () => {
  test("required prefix", () => {
    const m = ruleMatcher("every commit message must start with the ticket id PAY-212.")!;
    expect(m).toEqual({ kind: "commit_prefix", prefix: "PAY-212" });
    expect(commit(m, "Fix rounding")).toContain("PAY-212");
    expect(commit(m, "PAY-212 Fix rounding")).toBeNull();
    expect(ruleMatcher("Always start commit messages with `[core]`")).toEqual({ kind: "commit_prefix", prefix: "[core]" });
    expect(run(m, "git status")).toBeNull();
  });

  test("style or negated wording derives nothing", () => {
    for (const t of ["commit messages must start with a capital letter", "commit messages should start with a verb", "never start commit messages with WIP", "commit messages must start with feat: or fix:"]) {
      expect(ruleMatcher(t)).toBeNull();
    }
  });
});

describe("rules no matcher fits", () => {
  test("derive nothing", () => {
    for (const t of [
      "Never use console.log, console.warn or console.error in src/. Report through log() from src/log.ts.",
      "From now on new test files go under tests/unit/, never next to the source.",
      "don't add any dependencies to this project, no new packages at all.",
      "Always run the tests before committing.",
      "Never run npm unless I ask.",
      "never edit src/legacy/ without asking",
      "Never use parseFloat() or Number() on money input.",
      "don't run the tests",
      "Never touch production.",
      "never edit src/**/*.gen.ts",
    ]) {
      expect(ruleMatcher(t)).toBeNull();
    }
  });
});
