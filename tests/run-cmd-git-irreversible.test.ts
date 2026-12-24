import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "lma-git-irr-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function verdict(command: string, extra: Record<string, unknown>) {
  const opts = { mode: "build", projectRoot: root, stateDir: join(root, ".st"), registry: defaultRegistry(), ...extra };
  return check("run_cmd", { command, cwd: root }, opts as never);
}

for (const cmd of ["git reset --hard HEAD~1", "git switch -f main", "git checkout -- a.txt"]) {
  test(`${cmd} asks as irreversible in build`, () => {
    const v = verdict(cmd, {});
    expect(v.verdict).toBe("ask");
    expect((v as { askScope?: string }).askScope).toBe("irreversible");
    expect((v as { reversibility?: string }).reversibility).toBe("irreversible");
  });

  test(`${cmd} runs in auto`, () => {
    expect(verdict(cmd, { autoTier: true }).verdict).toBe("allow");
  });
}

test("git status stays reversible and allowed in build", () => {
  expect(verdict("git status", {}).verdict).toBe("allow");
});

test("commit stays hard-denied in auto; push and rebase run", () => {
  expect(verdict("git commit -m x", { autoTier: true }).verdict).toBe("deny");
  for (const cmd of ["git push", "git rebase main"]) {
    expect(verdict(cmd, { autoTier: true }).verdict).toBe("allow");
  }
});

test("git -C . reset is still marked irreversible", () => {
  const v = verdict("git -C . reset --hard", {});
  expect(v.verdict).toBe("ask");
  expect((v as { reversibility?: string }).reversibility).toBe("irreversible");
});
