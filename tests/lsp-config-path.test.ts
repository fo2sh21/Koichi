import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { lspOutsideItemsForProject, openEngineLspForProject } from "../src/runtime/lsp-home.ts";

const savedEnv = {
  userConfig: process.env[USER_CONFIG_ENV],
  home: process.env.HOME,
  userprofile: process.env.USERPROFILE,
};
const temps: string[] = [];

afterEach(() => {
  delete process.env[USER_CONFIG_ENV];
  if (savedEnv.userConfig !== undefined) process.env[USER_CONFIG_ENV] = savedEnv.userConfig;
  if (savedEnv.home === undefined) delete process.env.HOME;
  else process.env.HOME = savedEnv.home;
  if (savedEnv.userprofile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedEnv.userprofile;
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function makeEnv() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "koichi-lsp-cfg-path-")));
  temps.push(base);
  const home = join(base, "home");
  const stateDir = join(base, "portable", "state");
  const projectRoot = join(base, "proj");
  const bin = join(base, "bin");
  for (const d of [home, stateDir, projectRoot, bin]) mkdirSync(d, { recursive: true });
  delete process.env[USER_CONFIG_ENV];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const configPath = join(dirname(stateDir), "config.json");
  return { base, stateDir, projectRoot, bin, configPath };
}

function pathEnv(bin: string): Record<string, string | undefined> {
  return { PATH: bin, ...(process.platform === "win32" ? { PATHEXT: ".EXE" } : {}) };
}

describe("language server config path follows the state directory", () => {
  test("a config beside a non-default state dir can turn language servers off", () => {
    const { stateDir, projectRoot, bin, configPath } = makeEnv();
    writeFileSync(configPath, JSON.stringify({ codeGraph: { lsp: { enabled: false } } }), "utf8");
    const exe = join(bin, process.platform === "win32" ? "pyright-langserver.EXE" : "pyright-langserver");
    writeFileSync(exe, "x", "utf8");

    const lsp = openEngineLspForProject({ stateDir, projectRoot, env: pathEnv(bin) });
    expect(lsp?.config.enabled).toBe(false);
    expect(lsp?.definedIn).toBe(configPath);
    expect(lspOutsideItemsForProject(stateDir, projectRoot, { env: pathEnv(bin) })).toEqual([]);
  });

  test("a command in the config beside the state dir is used and named as its source", () => {
    const { stateDir, projectRoot, bin, configPath } = makeEnv();
    writeFileSync(
      configPath,
      JSON.stringify({
        codeGraph: {
          lsp: {
            servers: {
              tsgo: { command: [process.execPath, "--from-state-config"] },
            },
          },
        },
      }),
      "utf8",
    );

    const lsp = openEngineLspForProject({ stateDir, projectRoot, env: pathEnv(bin) });
    expect(lsp?.config.enabled).toBe(true);
    expect(lsp?.definedIn).toBe(configPath);
    const items = lspOutsideItemsForProject(stateDir, projectRoot, { env: pathEnv(bin) });
    const tsgo = items.find((item) => item.name === "tsgo");
    expect(tsgo?.definedIn).toBe(configPath);
    expect(tsgo?.run).toEqual({ type: "program", command: process.execPath, args: ["--from-state-config"] });
  });
});
