import { describe, expect, test } from "bun:test";
import { check } from "../src/gateway/chain.ts";
import { effectivePermissions } from "../src/gateway/permissions/effective.ts";
import { autoApproveMayAnswer } from "../src/graph/engine/hook-answer.ts";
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
  ];

  for (const [label, args] of blocked) {
    test(`blocks: ${label}`, () => {
      const res = mayAutoApproveCmd(args);
      expect(res.allowed, JSON.stringify({ label, eff: res.verdict.effectiveEffectClass, also: res.verdict.classification?.alsoEffects, cat: res.verdict.permission?.category, scope: res.verdict.askScope, rev: res.verdict.reversibility, outW: res.verdict.classification?.outsideWrite, outU: res.verdict.classification?.outsideUnclear, reason: res.verdict.reason })).toBe(false);
    });
  }

  test("allows ordinary single project command", () => {
    const res = mayAutoApproveCmd({ command: "bun test ./tests/hooks-set.test.ts" });
    expect(res.allowed).toBe(true);
  });
});
