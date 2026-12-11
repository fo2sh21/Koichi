import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const denyCommands = [
  "env git commit -m x",
  "timeout 5 git commit -m x",
  "nice -n 5 git commit -m x",
  "xargs git commit -m x",
  "npx git commit -m x",
  "bunx git commit -m x",
  'bash -c "git commit -m x"',
  'sh -c "git commit -m x"',
  "cmd /c git commit -m x",
  'powershell -Command "git commit -m x"',
  "env FOO=1 git commit -m x",
  "timeout 5 git push",
  "env timeout 5 git commit -m x",
  'bash -c "git add . && git commit -m x"',
  'bash -lc "git commit -m x"',
  'cmd /c "git commit -m x"',
  "bun x git commit -m x",
  'npx -c "git commit -m x"',
];

const notDenyCommands = [
  "env FOO=1 bun test",
  "timeout 5 bun test",
  'bash -c "ls"',
  "env git log",
  "timeout 5 git log",
  "xargs git log",
  "npx git log",
  'bash -c "git log"',
  "cmd /c git log",
  'powershell -Command "git log"',
  'bash -c \'git log "$X"\'',
];

function makeRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lma-git-unwrap-")));
  return root;
}

describe("run_cmd denies wrapped git writes", () => {
  for (const autoTier of [true, false]) {
    for (const command of denyCommands) {
      test(`${autoTier ? "auto" : "ask"} denies: ${command}`, () => {
        const root = makeRoot();
        try {
          const opts = {
            mode: "build",
            projectRoot: root,
            stateDir: join(root, ".st"),
            registry: defaultRegistry(),
            autoTier,
          };
          const v = check("run_cmd", { command, cwd: root }, opts as never) as {
            verdict: string;
            reason?: string;
          };
          expect(v.verdict).toBe("deny");
          expect(v.reason ?? "").toContain("is denied in run_cmd");
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      });
    }
  }

  for (const command of notDenyCommands) {
    test(`auto does not deny: ${command}`, () => {
      const root = makeRoot();
      try {
        const opts = {
          mode: "build",
          projectRoot: root,
          stateDir: join(root, ".st"),
          registry: defaultRegistry(),
          autoTier: true,
        };
        const v = check("run_cmd", { command, cwd: root }, opts as never) as {
          verdict: string;
          reason?: string;
        };
        expect(v.reason ?? "").not.toContain("is denied in run_cmd");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

describe("run_cmd denies wrapped git config overrides", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lma-git-unwrap-cfg-")));
  const opts = { mode: "build", projectRoot: root, stateDir: join(root, ".st"), registry: defaultRegistry(), autoTier: true };
  const verdict = (command: string) => check("run_cmd", { command, cwd: root }, opts as never) as { verdict: string; reason?: string };

  test("an alias override behind a wrapper is denied", () => {
    for (const command of ["env git -c alias.ci=commit ci -m x", 'bash -c "git -c alias.ci=commit ci -m x"']) {
      const v = verdict(command);
      expect(v.verdict).toBe("deny");
      expect(v.reason ?? "").toContain("overrides are not allowed in run_cmd");
    }
  });

  test("a wrapped config read is not denied as an override", () => {
    for (const command of ["env git config --get user.name", 'bash -c "git config user.name"']) {
      expect(verdict(command).reason ?? "").not.toContain("overrides are not allowed");
    }
    rmSync(root, { recursive: true, force: true });
  });
});
