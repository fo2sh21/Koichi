import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, type CheckOptions } from "../../src/gateway/chain.ts";
import { classifyContext } from "../../src/gateway/classify.ts";
import {
  categoriesFor,
  type CallFacts,
} from "../../src/gateway/permissions/categories.ts";
import { decide, type PermMode } from "../../src/gateway/permissions/decide.ts";
import { DEFAULT_TABLE } from "../../src/gateway/permissions/table.ts";
import { defaultRegistry, getTool } from "../../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

const registry = defaultRegistry();

interface Ctx {
  root: string;
  ext: string;
  harness: string;
  stateDir: string;
}

function setup(): Ctx {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-permeq-")));
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  const harness = join(base, "harness");
  mkdirSync(root, { recursive: true });
  mkdirSync(ext, { recursive: true });
  mkdirSync(harness, { recursive: true });
  writeFileSync(join(root, "a.txt"), "a");
  writeFileSync(join(ext, "outside.txt"), "o");
  return { root, ext, harness, stateDir: join(base, "state") };
}

interface Call {
  name: string;
  tool: string;
  args: Record<string, unknown>;
  over?: Partial<CheckOptions>;
}

function calls(ctx: Ctx): Call[] {
  const out = (file: string): string => join(ctx.ext, file);
  return [
    { name: "read inside", tool: "read_file", args: { path: "a.txt" } },
    { name: "command writes outside", tool: "run_cmd", args: { command: `git diff --output=${out("d.txt")}` } },
    { name: "command writes inside", tool: "run_cmd", args: { command: "git diff --output=d.txt" } },
    { name: "read outside", tool: "read_file", args: { path: out("outside.txt") } },
    { name: "list dir", tool: "list_dir", args: { path: "." } },
    { name: "write new", tool: "write_file", args: { path: "new.txt", content: "x" } },
    { name: "write overwrite", tool: "write_file", args: { path: "a.txt", content: "y" } },
    { name: "write outside", tool: "write_file", args: { path: out("new-out.txt"), content: "x" } },
    { name: "delete inside", tool: "delete_path", args: { path: "a.txt" } },
    { name: "delete outside", tool: "delete_path", args: { path: out("outside.txt") } },
    { name: "move inside", tool: "move_path", args: { from: "a.txt", to: "b.txt" } },
    { name: "move outside", tool: "move_path", args: { from: out("outside.txt"), to: out("moved.txt") } },
    { name: "git commit", tool: "git_commit", args: { message: "x" } },
    {
      name: "irreversible inside",
      tool: "write_file",
      args: { path: "a.txt", content: "y" },
      over: { nodeReversibility: "irreversible" },
    },
    {
      name: "irreversible outside",
      tool: "write_file",
      args: { path: out("outside.txt"), content: "y" },
      over: { nodeReversibility: "irreversible" },
    },
    { name: "cmd ls", tool: "run_cmd", args: { command: "ls" } },
    { name: "cmd git status", tool: "run_cmd", args: { command: "git status" } },
    { name: "cmd git log", tool: "run_cmd", args: { command: "git log" } },
    { name: "cmd git diff", tool: "run_cmd", args: { command: "git diff" } },
    { name: "cmd git branch", tool: "run_cmd", args: { command: "git branch --list" } },
    { name: "cmd cat", tool: "run_cmd", args: { command: "cat a.txt" } },
    { name: "cmd git ls-files", tool: "run_cmd", args: { command: "git ls-files" } },
    { name: "cmd test", tool: "run_cmd", args: { command: "bun test" } },
    { name: "cmd git pull", tool: "run_cmd", args: { command: "git pull" } },
    { name: "cmd git fetch", tool: "run_cmd", args: { command: "git fetch" } },
    { name: "cmd python", tool: "run_cmd", args: { command: "python -c \"print(1)\"" } },
    { name: "cmd node", tool: "run_cmd", args: { command: "node -e \"1\"" } },
    { name: "cmd powershell", tool: "run_cmd", args: { command: "powershell -c \"echo hi\"" } },
    { name: "network curl", tool: "run_cmd", args: { command: "curl https://example.invalid" } },
    { name: "network gh view", tool: "gh", args: { args: ["issue", "view", "1"] } },
    { name: "network gh api", tool: "gh", args: { args: ["api", "repos/x/y"] } },
    { name: "publish gh create", tool: "gh", args: { args: ["issue", "create", "--title", "t"] } },
    { name: "publish gh release", tool: "gh", args: { args: ["release", "create", "v1"] } },
    { name: "system detached", tool: "run_cmd", args: { command: "git status", background: "detached" } },
    { name: "harness git config", tool: "write_file", args: { path: ".git/info/exclude", content: "x" } },
    {
      name: "harness root write",
      tool: "write_file",
      args: { path: join(ctx.harness, "x.json"), content: "{}" },
      over: { harnessRoot: ctx.harness },
    },
  ];
}

function optsFor(ctx: Ctx, mode: PermMode, over?: Partial<CheckOptions>): CheckOptions {
  const base: CheckOptions = {
    mode: mode === "plan" ? "plan" : "build",
    projectRoot: ctx.root,
    stateDir: ctx.stateDir,
    registry,
    outsideRootPolicy: { allowedRoots: [ctx.ext, ctx.harness] },
    ...over,
  };
  if (mode === "auto") base.autoTier = true;
  return base;
}

describe("equivalence with check()", () => {
  test("36 calls reproduce check() verdicts in plan, build and auto", () => {
    const ctx = setup();
    const list = calls(ctx);
    expect(list.length).toBe(36);
    for (const call of list) {
      const def = getTool(registry, call.tool);
      if (!def) throw new Error(`unknown tool ${call.tool}`);
      for (const mode of ["plan", "build", "auto"] as const) {
        const opts = optsFor(ctx, mode, call.over);
        const v = check(call.tool, call.args, opts);
        const ctxForBase = classifyContext(
          ctx.root,
          {
            stateDir: ctx.stateDir,
            ...(opts.harnessRoot !== undefined ? { harnessRoot: opts.harnessRoot } : {}),
            allowedRoots: [ctx.ext, ctx.harness],
          },
          v.abs,
        );
        const base = def.classify?.(call.args, ctxForBase);
        const facts: CallFacts = {
          tier: def.tier,
          effectClass: v.classification?.effectClass ?? v.effectiveEffectClass ?? def.effectClass ?? "read",
          readOnly: base?.readOnly ?? false,
          inProjectRoot: v.inProjectRoot ?? true,
          outsideWrite: v.classification?.outsideWrite ?? false,
          reversibility: v.reversibility ?? "reversible",
        };
        const d = decide(mode, categoriesFor(facts), DEFAULT_TABLE);
        const expected = d.value === "deny" ? "deny" : d.value === "allow" ? "allow" : "ask";
        expect(v.verdict, `${call.name} ${mode}: ${v.reason} -> ${d.category}`).toBe(expected);
      }
    }
  });
});
