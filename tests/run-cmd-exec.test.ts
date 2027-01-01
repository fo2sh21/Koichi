import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { scrubStringWithFlag } from "../src/core/scrub.ts";
import { dirname, join } from "node:path";import type { RunCmdResult } from "../src/tools/run_cmd/exec.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { stallNote, timeoutNote } from "../src/tools/run_cmd/limits.ts";

const EXE = process.platform === "win32" ? ".EXE" : "";
const dirs: string[] = [];
let savedPath: string | undefined;
let root = "";
let bin = "";

function run(command: string, extra?: Record<string, unknown>): Promise<RunCmdResult> {
  const ctx = { projectRoot: root, ...(extra ?? {}) };
  return runCmdTool.run({ command, ...extraArgs(extra) }, ctx) as Promise<RunCmdResult>;
}

function extraArgs(extra?: Record<string, unknown>): Record<string, unknown> {
  if (!extra) return {};
  const out: Record<string, unknown> = {};
  for (const k of ["cwd", "timeoutSeconds", "stallSeconds"]) {
    if (extra[k] !== undefined) out[k] = extra[k];
  }
  return out;
}


function withTilde(p: string): string {
  const home = homedir();
  if (!home) return p;
  if (process.platform === "win32") {
    const i = p.toLowerCase().indexOf(home.toLowerCase());
    return i === -1 ? p : `${p.slice(0, i)}~${p.slice(i + home.length)}`;
  }
  return p.split(home).join("~");
}

beforeAll(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-runcmd-exec-")));
  dirs.push(base);
  root = join(base, "proj");
  bin = join(base, "bin");
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(root, "sub"), { recursive: true });
  const js = (name: string, content: string): string => {
    const p = join(bin, name);
    writeFileSync(p, content);
    return p;
  };
  js("ok.mjs", "process.stdout.write(\"ok-mark\\n\");\n");
  js("ok2.mjs", "process.stdout.write(\"ok2-mark\\n\");\n");
  js("fail.mjs", "process.stdout.write(\"fail-mark\\n\");\nprocess.exitCode = 3;\n");
  js("whoami.mjs", "process.stdout.write(process.execPath + \"\\n\");\n");
  js("gen.mjs", "process.stdout.write(\"alpha\\nbeta\\n\");\n");
  js(
    "upper.mjs",
    "let s = \"\";\nprocess.stdin.setEncoding(\"utf8\");\nprocess.stdin.on(\"data\", (c) => { s += c; });\nprocess.stdin.on(\"end\", () => { process.stdout.write(s.toUpperCase()); });\n",
  );
  js("env.mjs", "process.stdout.write(JSON.stringify(process.env));\n");
  js("silent.mjs", "setTimeout(() => {}, 15000);\n");
  js("sleeper.mjs", "setTimeout(() => {}, 30000);\n");
  js(
    "spawner.mjs",
    "import { spawn } from \"node:child_process\";\nconst kid = spawn(process.execPath, [process.argv[2]], { stdio: \"ignore\" });\nprocess.stdout.write(`child=${process.pid} grandchild=${kid.pid}\\n`);\nsetTimeout(() => {}, 30000);\n",
  );
  js(
    "progress.mjs",
    "process.stdout.write(\"20%\\r40%\\r100%\\n\" + \"\\u001b[32mgreen\\u001b[0m plain\\n\");\n",
  );
  js("big.mjs", "process.stdout.write(\"x\".repeat(2 * 1024 * 1024));\n");
  js("echo.mjs", "process.stdout.write((process.argv[2] ?? \"\") + \"\\n\");\n");
  js("cwd.mjs", "process.stdout.write(process.cwd() + \"\\n\");\n");
  const target = js("shimtool-target.mjs", "process.stdout.write(\"shim-exec=\" + process.execPath + \" arg=\" + (process.argv[2] ?? \"\") + \"\\n\");\n");
  writeFileSync(join(bin, "shimtool.cmd"), `@\"${target}\" %*\n`);
  const nodeLink = join(bin, `node${EXE}`);
  try {
    linkSync(process.execPath, nodeLink);
  } catch {
    try {
      symlinkSync(process.execPath, nodeLink);
    } catch {
      copyFileSync(process.execPath, nodeLink);
    }
  }
  if (process.platform !== "win32") {
    const direct = join(bin, "directtool");
    writeFileSync(direct, `#!${process.execPath}\nprocess.stdout.write("direct-ok\\n");\n`);
    chmodSync(direct, 0o755);
  }
  savedPath = process.env.PATH;
  process.env.PATH = bin;
});

afterAll(() => {
  if (savedPath !== undefined) process.env.PATH = savedPath;
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

describe("run_cmd execution", () => {
  test("a single command runs and reports its exit code and output", async () => {
    const ok = await run(`node ${join(bin, "ok.mjs")}`);
    expect(ok.exitCode).toBe(0);
    expect(ok.output).toBe("ok-mark\n");
    expect(ok.truncated).toBe(false);
    expect(typeof ok.durationMs).toBe("number");
    const fail = await run(`node ${join(bin, "fail.mjs")}`);
    expect(fail.exitCode).toBe(3);
    expect(fail.output).toBe("fail-mark\n");
  });

  test("a pipe passes data between stages without a shell", async () => {
    const r = await run(`node ${join(bin, "gen.mjs")} | node ${join(bin, "upper.mjs")}`);
    expect(r.exitCode).toBe(0);
    expect(r.output).toBe("ALPHA\nBETA\n");
  });

  test("spawned executables are only the runtime binary", async () => {
    const launched = join(bin, `node${EXE}`);
    const allowed = [withTilde(launched).toLowerCase(), withTilde(realpathSync(process.execPath)).toLowerCase()];
    const direct = await run(`node ${join(bin, "whoami.mjs")}`);
    expect(direct.exitCode).toBe(0);
    expect(direct.output.trim().length).toBeGreaterThan(0);
    expect(allowed).toContain(direct.output.trim().toLowerCase());
    expect(direct.output).not.toContain("cmd.exe");
    const shimmed = await run(`shimtool.cmd shim-arg`);
    expect(shimmed.exitCode).toBe(0);
    expect(allowed).toContain(shimmed.output.split(" ")[0]!.replace("shim-exec=", "").trim().toLowerCase());
    expect(shimmed.output).toContain("arg=shim-arg");
    expect(shimmed.output).not.toContain("cmd.exe");
  });

  test("a .cmd shim resolves through the runtime binary on a bare name", async () => {
    if (process.platform !== "win32") return;
    const r = await run(`shimtool bare-arg`);
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("arg=bare-arg");
  });

  test("&&, || and ; follow exit codes", async () => {
    const andPass = await run(`node ${join(bin, "ok.mjs")} && node ${join(bin, "ok2.mjs")}`);
    expect(andPass.exitCode).toBe(0);
    expect(andPass.output).toBe("ok-mark\nok2-mark\n");
    const andSkip = await run(`node ${join(bin, "fail.mjs")} && node ${join(bin, "ok2.mjs")}`);
    expect(andSkip.exitCode).toBe(3);
    expect(andSkip.output).toBe("fail-mark\n");
    const orRun = await run(`node ${join(bin, "fail.mjs")} || node ${join(bin, "ok2.mjs")}`);
    expect(orRun.exitCode).toBe(0);
    expect(orRun.output).toBe("fail-mark\nok2-mark\n");
    const orSkip = await run(`node ${join(bin, "ok.mjs")} || node ${join(bin, "ok2.mjs")}`);
    expect(orSkip.exitCode).toBe(0);
    expect(orSkip.output).toBe("ok-mark\n");
    const seq = await run(`node ${join(bin, "fail.mjs")} ; node ${join(bin, "ok2.mjs")}`);
    expect(seq.exitCode).toBe(0);
    expect(seq.output).toBe("fail-mark\nok2-mark\n");
  });

  test("the child env drops parent secrets and pins fixed values", async () => {
    process.env.NODE_OPTIONS = "parent-node-options";
    process.env.GITHUB_TOKEN = "parent-token-1";
    try {
      const r = await run(`node ${join(bin, "env.mjs")}`);
      expect(r.exitCode).toBe(0);
      const env = JSON.parse(r.output) as Record<string, string>;
      const pathKey = Object.keys(env).find((k) => (process.platform === "win32" ? k.toUpperCase() : k) === "PATH");
      expect(pathKey ? env[pathKey] : undefined).toBe(scrubStringWithFlag(bin).out);
      expect(env.TERM).toBe("dumb");
      expect(env.NO_COLOR).toBe("1");
      expect(env.GIT_TERMINAL_PROMPT).toBe("0");
      expect("GIT_CEILING_DIRECTORIES" in env).toBe(false);
      expect("NODE_OPTIONS" in env).toBe(false);
      expect("GITHUB_TOKEN" in env).toBe(false);
    } finally {
      delete process.env.NODE_OPTIONS;
      delete process.env.GITHUB_TOKEN;
    }
  });

  test("the stall watchdog stops a silent child", async () => {
    const r = await run(`node ${join(bin, "silent.mjs")}`, { stallSeconds: 1 });
    expect(r.stalled).toBe(true);
    expect(r.timedOut).toBeUndefined();
    expect(r.exitCode).toBeNull();
    expect(r.output).toContain("[stopped: no output for 1s.");
    expect(r.output).toContain("raise stallSeconds (up to 3600)");
  });

  test("a command stopped by its time limit says so and what to try next, after its own output", async () => {
    const r = await run(`node ${join(bin, "spawner.mjs")} ${join(bin, "sleeper.mjs")}`, { timeoutSeconds: 2 });
    expect(r.timedOut).toBe(true);
    expect(r.output).toMatch(/grandchild=\d+\s*\n\[stopped: still running after 2s\. If it needs longer, raise timeoutSeconds \(up to 3600\) or start it with background: "run"\]$/);
  });

  test("a command stopped at the highest limit is not told to raise it", () => {
    expect(timeoutNote(3600)).not.toContain("raise");
    expect(stallNote(3600)).not.toContain("raise");
  });

  test("the description gives the default limits", () => {
    expect(runCmdTool.description).toContain("Stops after 600s, or 120s with no output");
  });

  test("tree-kill leaves neither the child nor the grandchild alive", async () => {
    const r = await run(`node ${join(bin, "spawner.mjs")} ${join(bin, "sleeper.mjs")}`, { timeoutSeconds: 2 });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBeNull();
    const m = /child=(\d+) grandchild=(\d+)/.exec(r.output);
    expect(m).not.toBeNull();
    for (const pid of [Number(m![1]), Number(m![2])]) {
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    }
  });

  test("carriage-return progress collapses and ANSI escapes are stripped", async () => {
    const r = await run(`node ${join(bin, "progress.mjs")}`);
    expect(r.exitCode).toBe(0);
    expect(r.output).toBe("100%\ngreen plain\n");
  });

  test("output over the cap is marked truncated", async () => {
    const r = await run(`node ${join(bin, "big.mjs")}`);
    expect(r.exitCode).toBe(0);
    expect(r.truncated).toBe(true);
    expect(r.output.length).toBeLessThan(1 << 20);
    expect(r.output).toContain("chars not kept");
  });

  test("fold keeps head and tail with a dropped-chars marker", () => {
    const output = "a".repeat(50) + "b".repeat(50) + "c".repeat(50);
    const result = { exitCode: 0, output, truncated: false, durationMs: 1 };
    const folded = runCmdTool.fold!(result, 60) as RunCmdResult;
    expect(folded.output.length).toBeLessThanOrEqual(60);
    expect(folded.output).toContain("chars omitted");
    expect(folded.output.startsWith("a".repeat(10))).toBe(true);
    expect(folded.output.endsWith("c".repeat(10))).toBe(true);
    expect(folded.output).not.toContain("\n");
    expect(folded.exitCode).toBe(0);
    expect(folded.truncated).toBe(false);
    const short = { exitCode: 0, output: "abc", truncated: false, durationMs: 1 };
    expect(runCmdTool.fold!(short, 10)).toBe(short);
  });

  test("a secret-looking value in output is masked", async () => {
    const secret = "sk-" + "t3stK3y-12345678";
    const r = await run(`node ${join(bin, "echo.mjs")} ${secret}`);
    expect(r.exitCode).toBe(0);
    expect(r.output).not.toContain(secret);
    expect(r.output).toContain("[REDACTED");
  });

  test("an unparseable command fails to run", async () => {
    await expect(run(`node ${join(bin, "ok.mjs")} $(oops)`)).rejects.toThrow("cannot run an unparseable command");
  });

  test("an opaque command without approval is refused like the gateway would", async () => {
    await expect(run(`powershell -c Get-Date`)).rejects.toThrow("requires approval");
  });

  test("an opaque command the user approved does run", async () => {
    const out = await run(`node -e "process.stdout.write('eval-ok')"`, { approvedBy: "ask-test-1" });
    expect(out.exitCode).toBe(0);
    expect(out.output).toBe("eval-ok");
  });

  test("resolve is checked again at run time", async () => {
    const target = join(bin, "late-target.mjs");
    writeFileSync(target, "process.stdout.write(\"late\\n\");\n");
    const shim = join(bin, "late.cmd");
    writeFileSync(shim, `@\"${target}\" %*\n`);
    const resolved = runCmdTool.resolve!({ command: `late.cmd` }, root, { allowedRoots: [] });
    expect("reason" in resolved).toBe(false);
    unlinkSync(shim);
    await expect(run(`late.cmd`)).rejects.toThrow("command not found");
  });

  test("cwd defaults to the project root and honors the resolved input", async () => {
    const atRoot = await run(`node ${join(bin, "cwd.mjs")}`);
    expect(atRoot.output.trim()).toBe(withTilde(realpathSync(root)));
    const sub = realpathSync(join(root, "sub"));
    const atSub = await run(`node ${join(bin, "cwd.mjs")}`, { cwd: "sub" });
    expect(atSub.output.trim()).toBe(withTilde(sub));
  });

  test("a direct executable runs without a shim", async () => {
    if (process.platform === "win32") return;
    const r = await run(`directtool`);
    expect(r.exitCode).toBe(0);
    expect(r.output).toBe("direct-ok\n");
  });
});
