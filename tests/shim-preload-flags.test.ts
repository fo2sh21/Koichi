import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveExecutable } from "../src/tools/run_cmd/resolve-exe.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function shim(cmdBody: string): { root: string; bin: string; preload: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-shim-flags-")));
  dirs.push(base);
  const root = join(base, "proj");
  const bin = join(base, "bin");
  mkdirSync(root);
  mkdirSync(bin);
  const preload = join(bin, "preload.js");
  const real = join(bin, "real-cli.js");
  writeFileSync(preload, "");
  writeFileSync(real, "");
  writeFileSync(join(bin, "mycli.cmd"), cmdBody);
  return { root, bin, preload };
}

test.if(process.platform === "win32")("skips a preload file after common value flags and picks the CLI script", () => {
  for (const flag of ["--require", "-r", "--import", "--loader", "--experimental-loader"]) {
    const { root, bin } = shim(`@ECHO off\r\n"node.exe" ${flag} "%~dp0\\preload.js" "%~dp0\\real-cli.js" %*\r\n`);
    expect(resolveExecutable("mycli", { projectRoot: root, env: { PATH: bin } })).toEqual({
      kind: "node-shim",
      script: join(bin, "real-cli.js"),
    });
  }
  for (const flag of ["--require=", "--import=", "--loader=", "--experimental-loader=", "-r="]) {
    const { root, bin } = shim(`@ECHO off\r\n"node.exe" ${flag}"%~dp0\\preload.js" "%~dp0\\real-cli.js" %*\r\n`);
    expect(resolveExecutable("mycli", { projectRoot: root, env: { PATH: bin } })).toEqual({
      kind: "node-shim",
      script: join(bin, "real-cli.js"),
    });
  }
});

test.if(process.platform === "win32")("allows unknown node flags before the CLI script", () => {
  for (const flag of ["--max-old-space-size=4096", "--experimental-vm-modules", "--stack-size=4096", "--stack-size 4096", "--inspect"]) {
    const { root, bin } = shim(`@ECHO off\r\n"node.exe" ${flag} "%~dp0\\real-cli.js" %*\r\n`);
    expect(resolveExecutable("mycli", { projectRoot: root, env: { PATH: bin } })).toEqual({
      kind: "node-shim",
      script: join(bin, "real-cli.js"),
    });
  }
});

test.if(process.platform === "win32")("allows a known value-free node flag before the CLI script", () => {
  const { root, bin } = shim(`"node.exe" --no-warnings --enable-source-maps "%~dp0\\real-cli.js" %*\r\n`);
  expect(resolveExecutable("mycli", { projectRoot: root, env: { PATH: bin } })).toEqual({
    kind: "node-shim",
    script: join(bin, "real-cli.js"),
  });
});

test.if(process.platform === "win32")("does not take a preload file with no CLI script as the program", () => {
  const { root, bin } = shim(`"node.exe" --require "%~dp0\\preload.js" %*\r\n`);
  expect(resolveExecutable("mycli", { projectRoot: root, env: { PATH: bin } }).kind).toBe("refused");
});

test.if(process.platform === "win32")("reads only the command that holds the arguments on an npm cmd-shim line", () => {
  const { root, bin } = shim(
    [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      "",
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ") ELSE (",
      '  SET "_prog=node"',
      "  SET PATHEXT=%PATHEXT:;.JS;=;%",
      ")",
      "",
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\t\\a.js" %*',
    ].join("\r\n"),
  );
  const target = join(bin, "node_modules", "t");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "a.js"), "");
  expect(resolveExecutable("mycli", { projectRoot: root, env: { PATH: bin } })).toEqual({
    kind: "node-shim",
    script: join(target, "a.js"),
  });
});

test.if(process.platform === "win32")("resolves pnpm and yarn cmd-shims", () => {
  const pnpm = shim(
    [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      "",
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ") ELSE (",
      '  SET "_prog=node"',
      "  SET PATHEXT=%PATHEXT:;.JS;=;%",
      ")",
      "",
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\pnpm\\bin\\pnpm.cjs" %*',
    ].join("\r\n"),
  );
  const pnpmBin = join(pnpm.bin, "node_modules", "pnpm", "bin");
  mkdirSync(pnpmBin, { recursive: true });
  writeFileSync(join(pnpmBin, "pnpm.cjs"), "");
  expect(resolveExecutable("mycli", { projectRoot: pnpm.root, env: { PATH: pnpm.bin } })).toEqual({
    kind: "node-shim",
    script: join(pnpmBin, "pnpm.cjs"),
  });

  const yarn = shim(
    [
      "@ECHO off",
      "SETLOCAL",
      "CALL :find_dp0",
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ") ELSE (",
      '  SET "_prog=node"',
      "  SET PATHEXT=%PATHEXT:;.JS;=;%",
      ")",
      '"%_prog%"  "%dp0%\\yarn.js" %*',
      "ENDLOCAL",
      "EXIT /b %errorlevel%",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
    ].join("\r\n"),
  );
  writeFileSync(join(yarn.bin, "yarn.js"), "");
  expect(resolveExecutable("mycli", { projectRoot: yarn.root, env: { PATH: yarn.bin } })).toEqual({
    kind: "node-shim",
    script: join(yarn.bin, "yarn.js"),
  });
});

test.if(process.platform === "win32")("resolves the older two-line node shim and other command separators", () => {
  const older = shim('"%~dp0\\node.exe" "%~dp0\\real-cli.js" %*\r\n');
  expect(resolveExecutable("mycli", { projectRoot: older.root, env: { PATH: older.bin } })).toEqual({
    kind: "node-shim",
    script: join(older.bin, "real-cli.js"),
  });

  for (const body of [
    '@ECHO "other.js" && "node.exe" "%~dp0\\real-cli.js" %*\r\n',
    '@ECHO "other.js" | "node.exe" "%~dp0\\real-cli.js" %*\r\n',
    '@ECHO "a & b" & "node.exe" "%~dp0\\real-cli.js" %*\r\n',
  ]) {
    const { root, bin } = shim(body);
    expect(resolveExecutable("mycli", { projectRoot: root, env: { PATH: bin } })).toEqual({
      kind: "node-shim",
      script: join(bin, "real-cli.js"),
    });
  }
});
