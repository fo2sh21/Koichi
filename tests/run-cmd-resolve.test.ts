import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { childEnv } from "../src/tools/run_cmd/env.ts";
import { isShellBuiltin, resolveExecutable } from "../src/tools/run_cmd/resolve-exe.ts";

const EXE = process.platform === "win32" ? ".EXE" : "";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(): { base: string; root: string; bin: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-runcmd-resolve-")));
  dirs.push(base);
  const root = join(base, "proj");
  const bin = join(base, "bin");
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  return { base, root, bin };
}

function stub(path: string, content = "stub"): void {
  writeFileSync(path, content);
}

describe("resolveExecutable", () => {
  test("finds a bare name in PATH", () => {
    const { root, bin } = scratch();
    stub(join(bin, `mytool${EXE}`));
    const r = resolveExecutable("mytool", { projectRoot: root, env: { PATH: bin } });
    expect(r).toEqual({ kind: "file", path: join(bin, `mytool${EXE}`) });
  });

  test("tries PATHEXT extensions in order", () => {
    const { root, bin } = scratch();
    stub(join(bin, "wit.EXE"));
    const env = { PATH: bin, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
    expect(resolveExecutable("wit", { projectRoot: root, env })).toEqual({ kind: "file", path: join(bin, "wit.EXE") });
    expect(resolveExecutable("wit.EXE", { projectRoot: root, env })).toEqual({ kind: "file", path: join(bin, "wit.EXE") });
  });

  test("skips relative PATH entries and entries inside the project", () => {
    const { root, bin } = scratch();
    const inner = join(root, "innerbin");
    mkdirSync(inner, { recursive: true });
    stub(join(inner, `tool${EXE}`));
    stub(join(bin, `tool${EXE}`));
    const env = { PATH: ["relbin", inner, bin].join(delimiter) };
    expect(resolveExecutable("tool", { projectRoot: root, env })).toEqual({ kind: "file", path: join(bin, `tool${EXE}`) });
  });

  test("on Windows an extensionless file is skipped for the PATHEXT match", () => {
    if (process.platform !== "win32") return;
    const { root, bin } = scratch();
    stub(join(bin, "tsc"));
    stub(join(bin, "tsc.EXE"));
    expect(resolveExecutable("tsc", { projectRoot: root, env: { PATH: bin } })).toEqual({ kind: "file", path: join(bin, "tsc.EXE") });
  });

  test("resolves a shim with the bare %~dp0 form", () => {
    const { root, bin } = scratch();
    const targetDir = join(bin, "node_modules", "t2", "bin");
    mkdirSync(targetDir, { recursive: true });
    stub(join(targetDir, "t2.js"));
    stub(join(bin, "t2.cmd"), '@"%~dp0\\node_modules\\t2\\bin\\t2.js" %*');
    expect(resolveExecutable("t2", { projectRoot: root, env: { PATH: bin } })).toEqual({ kind: "node-shim", script: join(targetDir, "t2.js") });
  });

  test("refuses a name with a path separator", () => {
    const { root } = scratch();
    for (const name of ["./run.sh", "../run.sh", "sub/run.sh", "sub\\run.sh"]) {
      const r = resolveExecutable(name, { projectRoot: root, env: {} });
      expect(r.kind).toBe("refused");
      if (r.kind === "refused") expect(r.reason).toContain("bun run <script>");
    }
  });

  test("resolves an npm-style .cmd shim with %~dp0% to its .js target", () => {
    const { root, bin } = scratch();
    const targetDir = join(bin, "node_modules", "tool", "bin");
    mkdirSync(targetDir, { recursive: true });
    stub(join(targetDir, "tool.js"));
    stub(join(bin, "tool.cmd"), '@IF EXIST "%~dp0%\\node.exe" (\r\n  "%~dp0%\\node_modules\\tool\\bin\\tool.js" %*\r\n)');
    const r = resolveExecutable("tool", { projectRoot: root, env: { PATH: bin } });
    expect(r).toEqual({ kind: "node-shim", script: join(targetDir, "tool.js") });
  });

  test("resolves a shim with the %dp0% parent form", () => {
    const { base, root } = scratch();
    const bindir = join(base, "bindir");
    const pkgbin = join(base, "pkg", "bin");
    mkdirSync(bindir, { recursive: true });
    mkdirSync(pkgbin, { recursive: true });
    stub(join(pkgbin, "x.js"));
    stub(join(bindir, "x.cmd"), '"%dp0%\\..\\pkg\\bin\\x.js" %*');
    const r = resolveExecutable("x", { projectRoot: root, env: { PATH: bindir } });
    expect(r).toEqual({ kind: "node-shim", script: join(pkgbin, "x.js") });
  });

  test("refuses an unparseable .bat including a BatBadBut-style payload", () => {
    const { root, bin } = scratch();
    stub(join(bin, "evil.bat"), '@echo off\r\n"x.bat" "&calc"\r\n');
    const r = resolveExecutable("evil", { projectRoot: root, env: { PATH: bin } });
    expect(r.kind).toBe("refused");
    if (r.kind === "refused") expect(r.reason).toBe("evil is a batch file and cannot run without cmd.exe");
  });

  test("refuses an unknown executable", () => {
    const { root, bin } = scratch();
    const r = resolveExecutable("no-such-tool-zzz", { projectRoot: root, env: { PATH: bin } });
    expect(r).toEqual({ kind: "refused", reason: "command not found: no-such-tool-zzz" });
  });

  test("refuses builtins with hints", () => {
    const { root } = scratch();
    const hints: Array<[string, string]> = [
      ["dir", "list_dir"],
      ["type", "read_file"],
      ["echo", "write_file"],
      ["copy", "move_path"],
      ["del", "delete_path"],
    ];
    for (const [name, tool] of hints) {
      const r = resolveExecutable(name, { projectRoot: root, env: {} });
      expect(r.kind).toBe("refused");
      if (r.kind === "refused") {
        expect(r.reason).toContain("shell builtin");
        expect(r.reason).toContain(tool);
      }
    }
    for (const name of [
      "cd",
      "set",
      "export",
      "move",
      "erase",
      "ren",
      "mkdir",
      "md",
      "rmdir",
      "rd",
      "cls",
      "pushd",
      "popd",
      "source",
      "alias",
    ]) {
      expect(isShellBuiltin(name)).toBe(true);
      expect(resolveExecutable(name, { projectRoot: root, env: {} }).kind).toBe("refused");
    }
    expect(isShellBuiltin("CD")).toBe(true);
    expect(isShellBuiltin("git")).toBe(false);
  });
});

describe("childEnv", () => {
  test("keeps the allowlist, drops the rest, and pins the fixed values", () => {
    const { root } = scratch();
    const out = childEnv(root, {
      PATH: "/bin",
      SYSTEMROOT: "C:\\Windows",
      HOME: "/home/u",
      NODE_OPTIONS: "--inspect",
      GITHUB_TOKEN: "sekrit",
      npm_config_x: "1",
      BUN_X: "1",
      GIT_DIR: "/repo/.git",
      PAGER: "less",
      EDITOR: "vim",
      SSH_AUTH_SOCK: "/sock",
    });
    expect(out.PATH).toBe("/bin");
    expect(out.SYSTEMROOT).toBe("C:\\Windows");
    expect(out.HOME).toBe("/home/u");
    expect(out.TERM).toBe("dumb");
    expect(out.NO_COLOR).toBe("1");
    expect(out.GIT_TERMINAL_PROMPT).toBe("0");
    expect("GIT_CEILING_DIRECTORIES" in out).toBe(false);
    for (const k of ["NODE_OPTIONS", "GITHUB_TOKEN", "npm_config_x", "BUN_X", "GIT_DIR", "PAGER", "EDITOR", "SSH_AUTH_SOCK"]) {
      expect(k in out).toBe(false);
    }
  });
});

describe("run-cmd-resolve-set-shim", () => {
  function shimScratch(): { root: string; bin: string; npmBin: string } {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-runcmd-setshim-")));
    dirs.push(base);
    const root = join(base, "proj");
    const bin = join(base, "bin");
    const npmBin = join(bin, "node_modules", "npm", "bin");
    mkdirSync(root, { recursive: true });
    mkdirSync(npmBin, { recursive: true });
    writeFileSync(join(npmBin, "npm-cli.js"), "");
    writeFileSync(join(npmBin, "npm-prefix.js"), "");
    return { root, bin, npmBin };
  }

  const NPM_CMD = [
    ":: Created by npm, please don't edit manually.",
    "@ECHO OFF",
    "SETLOCAL",
    'SET "NODE_EXE=%~dp0\\node.exe"',
    'IF NOT EXIST "%NODE_EXE%" (',
    '  SET "NODE_EXE=node"',
    ")",
    'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"',
    'SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"',
    "FOR /F \"delims=\" %%F IN ('CALL \"%NODE_EXE%\" \"%NPM_PREFIX_JS\"') DO (",
    '  SET "NPM_PREFIX_NPM_CLI_JS=%%F\\node_modules\\npm\\bin\\npm-cli.js"',
    ")",
    'IF EXIST "%NPM_PREFIX_NPM_CLI_JS%" (',
    '  SET "NPM_CLI_JS=%NPM_PREFIX_NPM_CLI_JS%"',
    ")",
    '"%NODE_EXE%" "%NPM_CLI_JS%" %*',
  ].join("\r\n");

  describe("npm 10+ style shims that set the script in a variable", () => {
    test("npm.cmd resolves to npm-cli.js, not npm-prefix.js", () => {
      const { root, bin, npmBin } = shimScratch();
      writeFileSync(join(bin, "npm.cmd"), NPM_CMD);
      expect(resolveExecutable("npm", { projectRoot: root, env: { PATH: bin } })).toEqual({ kind: "node-shim", script: join(npmBin, "npm-cli.js") });
    });

    test("a variable pointing at a missing script still refuses", () => {
      const { root, bin } = shimScratch();
      writeFileSync(join(bin, "ghost.cmd"), 'SET "CLI=%~dp0\\nope\\ghost.js"\r\n"node" "%CLI%" %*');
      expect(resolveExecutable("ghost", { projectRoot: root, env: { PATH: bin } }).kind).toBe("refused");
    });

    test("an unknown variable is not expanded", () => {
      const { root, bin } = shimScratch();
      writeFileSync(join(bin, "odd.cmd"), '"node" "%UNSET_VAR%\\x.js" %*');
      expect(resolveExecutable("odd", { projectRoot: root, env: { PATH: bin } }).kind).toBe("refused");
    });
  });
});
