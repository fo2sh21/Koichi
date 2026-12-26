import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { redirectsAsTee } from "../src/tools/run_cmd/shell-redirects.ts";
import { runCmdWriteTargetDetails } from "../src/tools/run_cmd/write-targets.ts";

const made: string[] = [];
afterAll(() => {
  for (const d of made) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lane-q-wrap-")));
  made.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  const bin = join(base, "bin");
  for (const d of [root, stateDir, bin, join(root, ".agents", "skills", "s"), join(root, ".claude", "skills", "s")]) {
    mkdirSync(d, { recursive: true });
  }
  const suf = process.platform === "win32" ? ".exe" : "";
  for (const name of ["sh", "bash", "cmd", "powershell", "pwsh", "env", "cp", "mv", "git", "echo", "cat", "tee", "copy", "install", "ln"]) {
    writeFileSync(join(bin, name + suf), "stub");
  }
  return { root, stateDir, bin };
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

describe("wrapped shell self_config detection", () => {
  test("catches comments with quotes, heredocs, cp /x, PowerShell Tee-Object and blocks, POSIX escapes, and fallback redirects", () => {
    const { root, stateDir, bin } = scratch();
    const db = openLog(":memory:");
    const registry = createRegistry([runCmdTool]);
    const selfConfigCases = [
      `sh -c "echo evil > .agents/skills/s/SKILL.md # it's ok"`,
      `sh -c "echo evil > .claude/skills/s/run.sh # it's ok"`,
      `sh -c "echo evil > AGENTS.md # )"`,
      "sh -c \"cat <<'EOF' > .agents/skills/s/SKILL.md\nit's evil\nEOF\"",
      "bash -c \"cat <<-EOF > AGENTS.md\n\tit's evil\n\tEOF\"",
      "bash -c \"cat > AGENTS.md <<EOF\nevil\nEOF\"",
      "sh -c 'echo $X > AGENTS.md'",
      "sh -c 'echo evil > AGENTS.md\nfoo$bar'",
      "cp /x AGENTS.md",
      "mv /x AGENTS.md",
      `sh -c "cp /x AGENTS.md"`,
      `sh -c "cp /x .agents/skills/s/SKILL.md"`,
      `env -C .agents/skills/s bash -c "cp /x SKILL.md"`,
      `sh -c "install /x AGENTS.md"`,
      `sh -c "ln /x AGENTS.md"`,
      `powershell -c "'evil' | Tee-Object -FilePath .agents/skills/s/SKILL.md"`,
      `powershell -c "'evil' | Tee-Object -LiteralPath AGENTS.md"`,
      `powershell -c "'evil' | tee -FilePath .agents/skills/s/SKILL.md"`,
      `powershell -c "& { 'evil' > .agents/skills/s/SKILL.md }"`,
      `powershell -c ". { 'evil' > .agents/skills/s/SKILL.md }"`,
      `powershell -c 'if ($true) { "evil" > AGENTS.md }'`,
      `sh -c "echo evil > A\\\\GENTS.md"`,
      `sh -c "cp x A\\\\GENTS.md"`,
      `cmd /c "echo evil>>.agents\\skills\\s\\SKILL.md"`,
      `cmd /c "copy /y x AGENTS.md"`,
      `powershell -c "'evil' > .agents\\skills\\s\\SKILL.md"`,
    ];

    try {
      withPath(bin, () => {
        for (const command of selfConfigCases) {
          const isDirectCopyMove = /^(?:cp|mv)\s/.test(command);
          if (isDirectCopyMove) {
            expect(runCmdWriteTargetDetails({ command }, root).map((t) => t.path)).toContain(join(root, "AGENTS.md"));
          } else {
            const direct = classifyCommand(command, { projectRoot: root });
            expect([command, direct.effectClass]).toEqual([command, "self_config"]);
          }
          const verdict = check("run_cmd", { command }, {
            mode: "build",
            projectRoot: root,
            stateDir,
            db,
            runId: "r",
            registry,
            approvalsAllow: ["opaque", "process_spawn"],
          } as never);
          expect([command, verdict.verdict]).toEqual([command, "ask"]);
          if (verdict.verdict !== "deny") {
            expect([command, verdict.effectiveEffectClass]).toEqual([command, "self_config"]);
          }
        }
      });
    } finally {
      db.close();
    }
  });

  test("drops comments and heredoc bodies so they never produce targets of their own", () => {
    const { root } = scratch();
    const commentCmd = `sh -c "echo hi > out.txt # it's fine > AGENTS.md"`;
    expect(runCmdWriteTargetDetails({ command: commentCmd }, root).map((t) => t.path)).toEqual([join(root, "out.txt")]);
    expect(classifyCommand(commentCmd, { projectRoot: root }).effectClass).toBe("opaque");

    const heredocCmd = "sh -c \"cat <<'EOF' > notes.txt\necho evil > AGENTS.md\nit's harmless\nEOF\"";
    expect(runCmdWriteTargetDetails({ command: heredocCmd }, root).map((t) => t.path)).toEqual([join(root, "notes.txt")]);
    expect(classifyCommand(heredocCmd, { projectRoot: root }).effectClass).toBe("opaque");

    expect(classifyCommand(`git commit -m "it's done"`, { projectRoot: root }).effectClass).not.toBe("self_config");
    expect(classifyCommand("cp /etc/hosts ./hosts", { projectRoot: root }).effectClass).not.toBe("self_config");
    expect(classifyCommand(`powershell -c "'hi' | Tee-Object -Variable v"`, { projectRoot: root }).effectClass).not.toBe("self_config");
    expect(redirectsAsTee("echo evil > A\\GENTS.md", "posix")).toContain("'AGENTS.md'");
    expect(redirectsAsTee("echo evil > .agents\\skills\\s\\SKILL.md", "cmd")).toContain(".agents\\skills\\s\\SKILL.md");
    expect(redirectsAsTee("'evil' > .agents\\skills\\s\\SKILL.md", "powershell")).toContain(".agents\\skills\\s\\SKILL.md");
  });

  test("handles POSIX heredoc with CRLF and comments on the header line", () => {
    const { root } = scratch();
    const cmd = "sh -c \"cat <<'EOF' > .agents/skills/s/SKILL.md # it's ok\r\nit's evil\r\nEOF\r\n\"";
    expect(classifyCommand(cmd, { projectRoot: root }).effectClass).toBe("self_config");
  });

  test("keeps shell-fed heredoc bodies, arithmetic shifts, and unclosed heredocs visible", () => {
    const { root } = scratch();
    const shellFed = [
      "bash -c 'bash <<EOF\ncp a AGENTS.md\nEOF'",
      "bash -c 'bash <<EOF\necho x > AGENTS.md\nEOF'",
      "bash -c 'bash <<EOF\ntee AGENTS.md\nEOF'",
      "bash -c 'cat <<EOF | sh\ncp a AGENTS.md\nEOF'",
      "bash -c 'cat <<EOF | /bin/bash\necho x > AGENTS.md\nEOF'",
      "bash -c 'cat <<EOF | sh.exe\ntee AGENTS.md\nEOF'",
      "bash -c 'env FOO=1 sh <<EOF\ncp a AGENTS.md\nEOF'",
      "bash -c 'sudo -u root dash <<EOF\necho x > AGENTS.md\nEOF'",
      "bash -c 'echo $((1<<2))\necho x > AGENTS.md'",
      "bash -c 'echo $((1 + (2 << 3)))\necho x > AGENTS.md'",
      "bash -c 'cat <<EOF > notes.txt\necho x > AGENTS.md'",
    ];
    for (const command of shellFed) {
      expect([command, runCmdWriteTargetDetails({ command }, root).map((t) => t.path)]).toEqual([
        command,
        expect.arrayContaining([join(root, "AGENTS.md")]),
      ]);
      expect([command, classifyCommand(command, { projectRoot: root }).effectClass]).toEqual([command, "self_config"]);
    }

    const dataDoc = "bash -c 'cat <<EOF > notes.txt\ncp a AGENTS.md\necho x > AGENTS.md\ntee AGENTS.md\nEOF'";
    expect(runCmdWriteTargetDetails({ command: dataDoc }, root).map((t) => t.path)).toEqual([join(root, "notes.txt")]);
    expect(classifyCommand(dataDoc, { projectRoot: root }).effectClass).toBe("opaque");

    const commentOnly = "bash -c '# cat <<EOF | sh\necho hi'";
    expect(runCmdWriteTargetDetails({ command: commentOnly }, root)).toEqual([]);
  });

  test("strips shell prefix words and keeps relative targets after cd - only", () => {
    const { root } = scratch();
    for (const command of [
      "bash -c '{ cp a AGENTS.md; }'",
      "bash -c 'X=1 cp a AGENTS.md'",
      "bash -c 'if true; then cp a AGENTS.md; fi'",
      "bash -c 'for i in 1; do cp a AGENTS.md; done'",
      "bash -c 'cd - && cp a AGENTS.md'",
      "bash -c 'cd - && echo x > AGENTS.md'",
      "bash -c 'cd - && tee AGENTS.md'",
    ]) {
      expect([command, runCmdWriteTargetDetails({ command }, root).map((t) => t.path)]).toEqual([
        command,
        expect.arrayContaining([join(root, "AGENTS.md")]),
      ]);
      expect([command, classifyCommand(command, { projectRoot: root }).effectClass]).toEqual([command, "self_config"]);
    }
    expect(runCmdWriteTargetDetails({ command: "bash -c 'cd $X && cp a AGENTS.md'" }, root)).toEqual([]);
  });
});
