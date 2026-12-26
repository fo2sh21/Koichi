import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";

const made: string[] = [];
afterAll(() => {
  for (const d of made) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lane-m-wrapped-")));
  made.push(base);
  const root = join(base, "proj");
  const bin = join(base, "bin");
  const stateDir = join(base, "state");
  for (const d of [root, bin, stateDir, join(root, ".agents", "skills", "s"), join(root, ".claude", "skills", "s"), join(root, ".git", "hooks")]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(join(root, "evil.md"), "evil\n");
  writeFileSync(join(root, "x"), "x\n");
  const suf = process.platform === "win32" ? ".exe" : "";
  for (const name of ["sh", "bash", "cmd", "powershell", "pwsh", "env", "cp", "touch", "git", "bun", "node"]) {
    writeFileSync(join(bin, name + suf), "stub");
  }
  return { root, bin, stateDir };
}

function withPath<T>(bin: string, fn: () => T): T {
  const saved = process.env.PATH;
  process.env.PATH = [bin, saved ?? ""].join(delimiter);
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
  }
}

function withCheck<T>(root: string, bin: string, fn: (opts: Record<string, unknown>) => T, approvalsAllow?: string[]): T {
  const db = openLog(":memory:");
  startRun(db, "r");
  try {
    const registry = createRegistry([runCmdTool]);
    return withPath(bin, () =>
      fn({
        mode: "build",
        projectRoot: root,
        stateDir: join(root, "..", "state"),
        db,
        runId: "r",
        registry,
        ...(approvalsAllow ? { approvalsAllow } : {}),
      }),
    );
  } finally {
    db.close();
  }
}

describe("shell-wrapped and env -C self-config writes", () => {
  test("count as self_config while keeping the opaque category", () => {
    const { root, bin, stateDir } = scratch();
    const commands = [
      'sh -c "cp evil.md .agents/skills/s/SKILL.md"',
      'sh -c "cp evil.md AGENTS.md"',
      'bash -c "touch .claude/skills/s/run.sh"',
      'cmd /c "copy evil.md AGENTS.md"',
      'cmd /c "copy evil.md .agents\\skills\\s\\SKILL.md"',
      'powershell -c "Set-Content AGENTS.md evil"',
      'pwsh -c "Out-File .claude/skills/s/SKILL.md"',
      "env -C .agents/skills/s touch SKILL.md",
      'sh -c "cd .agents/skills/s && touch SKILL.md"',
      'sh -c "cp x .git/hooks/pre-commit"',
      'sh -c "cp evil.md .cargo"',
      'sh -c "mv evil.md .vscode"',
    ];
    for (const command of commands) {
      const direct = classifyCommand(command, { projectRoot: root });
      expect([command, direct.effectClass]).toEqual([command, "self_config"]);
      expect([command, direct.alsoEffects ?? []]).toEqual([command, expect.arrayContaining(["opaque"])]);

      const v = withCheck(root, bin, (opts) => check("run_cmd", { command }, opts as never));
      expect([command, v.verdict]).toEqual([command, "ask"]);
      if (v.verdict !== "deny") expect([command, v.effectiveEffectClass]).toEqual([command, "self_config"]);
      if (v.verdict !== "deny") expect([command, v.classification?.alsoEffects ?? []]).toEqual([command, expect.arrayContaining(["opaque"])]);
    }
    expect(stateDir.length).toBeGreaterThan(0);
  });

  test("approvals.allow opaque no longer passes a shell write to AGENTS.md but still passes an ordinary write", () => {
    const { root, bin } = scratch();
    const blocked = withCheck(root, bin, (opts) => check("run_cmd", { command: 'sh -c "cp x AGENTS.md"' }, opts as never), ["opaque"]);
    expect(blocked.verdict).toBe("ask");
    if (blocked.verdict !== "deny") expect(blocked.effectiveEffectClass).toBe("self_config");

    const ordinaryDefault = withCheck(root, bin, (opts) => check("run_cmd", { command: 'sh -c "cp x notes.txt"' }, opts as never));
    expect(ordinaryDefault.verdict).toBe("ask");
    if (ordinaryDefault.verdict !== "deny") expect(ordinaryDefault.effectiveEffectClass).toBe("opaque");

    const allowed = withCheck(root, bin, (opts) => check("run_cmd", { command: 'sh -c "cp x notes.txt"' }, opts as never), ["opaque"]);
    expect([allowed.verdict, allowed.verdict === "deny" ? null : allowed.autoApprovedBy]).toEqual(["allow", "opaque"]);

    const notForSelfConfig = withCheck(root, bin, (opts) => check("run_cmd", { command: 'sh -c "cp x notes.txt"' }, opts as never), ["self_config"]);
    expect(notForSelfConfig.verdict).toBe("ask");
  });

  test("background run is self_config and background detached keeps persistent_effect", () => {
    const { root, bin } = scratch();
    const bgRun = withCheck(root, bin, (opts) => check("run_cmd", { command: 'sh -c "cp x AGENTS.md"', background: "run" }, opts as never), ["opaque"]);
    expect(bgRun.verdict).toBe("ask");
    if (bgRun.verdict !== "deny") expect(bgRun.effectiveEffectClass).toBe("self_config");

    const detached = withCheck(root, bin, (opts) => check("run_cmd", { command: 'sh -c "cp x AGENTS.md"', background: "detached" }, opts as never), ["opaque"]);
    expect(detached.verdict).toBe("ask");
    if (detached.verdict !== "deny") {
      expect(detached.effectiveEffectClass).toBe("persistent_effect");
      expect(detached.classification?.alsoEffects ?? []).toEqual(expect.arrayContaining(["opaque", "self_config"]));
    }
  });
});
