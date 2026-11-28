import { afterAll, describe, expect, test } from "bun:test";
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

function scratch(): { root: string; bin: string; npmBin: string } {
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
  "FOR /F \"delims=\" %%F IN ('CALL \"%NODE_EXE%\" \"%NPM_PREFIX_JS%\"') DO (",
  '  SET "NPM_PREFIX_NPM_CLI_JS=%%F\\node_modules\\npm\\bin\\npm-cli.js"',
  ")",
  'IF EXIST "%NPM_PREFIX_NPM_CLI_JS%" (',
  '  SET "NPM_CLI_JS=%NPM_PREFIX_NPM_CLI_JS%"',
  ")",
  '"%NODE_EXE%" "%NPM_CLI_JS%" %*',
].join("\r\n");

describe("npm 10+ style shims that set the script in a variable", () => {
  test("npm.cmd resolves to npm-cli.js, not npm-prefix.js", () => {
    const { root, bin, npmBin } = scratch();
    writeFileSync(join(bin, "npm.cmd"), NPM_CMD);
    expect(resolveExecutable("npm", { projectRoot: root, env: { PATH: bin } })).toEqual({ kind: "node-shim", script: join(npmBin, "npm-cli.js") });
  });

  test("a variable pointing at a missing script still refuses", () => {
    const { root, bin } = scratch();
    writeFileSync(join(bin, "ghost.cmd"), 'SET "CLI=%~dp0\\nope\\ghost.js"\r\n"node" "%CLI%" %*');
    expect(resolveExecutable("ghost", { projectRoot: root, env: { PATH: bin } }).kind).toBe("refused");
  });

  test("an unknown variable is not expanded", () => {
    const { root, bin } = scratch();
    writeFileSync(join(bin, "odd.cmd"), '"node" "%UNSET_VAR%\\x.js" %*');
    expect(resolveExecutable("odd", { projectRoot: root, env: { PATH: bin } }).kind).toBe("refused");
  });
});
