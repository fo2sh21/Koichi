import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";

let base: string;
let proj: string;
let fakeBin: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "outside-env-vars-")));
  proj = join(base, "proj");
  fakeBin = join(base, "bin");
  mkdirSync(proj, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(proj, "ok.js"), "1");
  writeFileSync(join(proj, "preload.js"), "1");
  writeFileSync(join(proj, "extra.js"), "1");
  writeFileSync(join(proj, "cfg.json"), "{}");
  writeFileSync(join(fakeBin, "stub.js"), "// stub");
  const ext = process.platform === "win32" ? ".cmd" : "";
  const content = process.platform === "win32"
    ? `@echo off\nnode "%~dp0\\stub.js" %*\n`
    : `#!/bin/sh\nexit 0\n`;
  writeFileSync(join(fakeBin, `node${ext}`), content, { mode: 0o755 });
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

const look = (envVars: Record<string, string>, layer: "project" | "local" | "user" = "project") =>
  inspectItem(
    outsideItem(
      "mcp-server",
      "env-test",
      { command: "node", args: [layer === "user" ? join(proj, "ok.js") : "./ok.js"], env: envVars },
      { layer, definedIn: "config.json", projectRoot: proj },
    ),
    { projectRoot: proj, env: { PATH: fakeBin } },
  );

describe("loader environment variables", () => {
  test("refuses loader and config variables in project and local items regardless of case", () => {
    const names = [
      "NODE_OPTIONS", "node_options", "NODE_PATH",
      "BUN_OPTIONS", "BUN_CONFIG_REGISTRY",
      "DENO_CONFIG", "DENO_CONFIG_FILE", "DENO_IMPORT_MAP",
      "NPM_CONFIG_USERCONFIG", "npm_config_registry",
      "YARN_RC_FILENAME", "PNPM_HOME",
      "UV_CONFIG_FILE", "UV_INDEX_URL", "UV_DEFAULT_INDEX", "UV_EXTRA_INDEX_URL", "UV_FIND_LINKS", "UV_PYTHON", "PIP_CONFIG_FILE",
      "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "COREPACK_HOME",
      "PYTHONSTARTUP", "PYTHONPATH", "PYTHONHOME",
      "RUBYOPT", "RUBYLIB",
      "PERL5OPT", "PERL5LIB", "PERL5DB",
      "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "CLASSPATH",
      "LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT",
      "DYLD_INSERT_LIBRARIES",
      "PATH", "Path", "PATHEXT", "COMSPEC",
      "BASH_ENV",
      "GIT_SSH_COMMAND", "GIT_EXEC_PATH", "GIT_CONFIG_COUNT",
    ];
    for (const layer of ["project", "local"] as const) {
      for (const name of names) {
        expect(() => look({ [name]: "x" }, layer)).toThrow(name);
      }
    }
  });

  test("allows ordinary environment variables", () => {
    const ordinary = {
      API_KEY: "abc:def",
      PORT: "3000",
      LOG_LEVEL: "info",
      DATABASE_URL: "postgres://user:pass@localhost/db",
      NODE_ENV: "production",
      ENV: "production",
    };
    expect(() => look(ordinary, "project")).not.toThrow();
    const cfg = join(proj, "cfg.json");
    writeFileSync(cfg, '{"env":1}');
    const h1 = look({ ENV: "./cfg.json" }, "project").hash;
    writeFileSync(cfg, '{"env":2}');
    expect(look({ ENV: "./cfg.json" }, "project").hash).not.toBe(h1);
  });

  test("hashes files named in env values (whole, word, after =, file URL, path list) for user and project items", () => {
    const preload = join(proj, "preload.js");
    const extra = join(proj, "extra.js");
    const cfg = join(proj, "cfg.json");

    writeFileSync(preload, "1");
    const b1 = look({ NODE_OPTIONS: `--require ${preload}` }, "user");
    expect(b1.warnings.some((w) => w.includes("NODE_OPTIONS"))).toBe(true);
    writeFileSync(preload, "2");
    expect(look({ NODE_OPTIONS: `--require ${preload}` }, "user").hash).not.toBe(b1.hash);

    writeFileSync(preload, "1");
    const b2 = look({ NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` }, "user").hash;
    writeFileSync(preload, "2");
    expect(look({ NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` }, "user").hash).not.toBe(b2);

    writeFileSync(cfg, '{"a":1}');
    const b3 = look({ APP_CONFIG: "./cfg.json" }, "project").hash;
    writeFileSync(cfg, '{"a":2}');
    expect(look({ APP_CONFIG: "./cfg.json" }, "project").hash).not.toBe(b3);

    writeFileSync(extra, "1");
    const b4 = look({ APP_LIST: [preload, extra].join(delimiter) }, "project").hash;
    writeFileSync(extra, "2");
    expect(look({ APP_LIST: [preload, extra].join(delimiter) }, "project").hash).not.toBe(b4);
  });

  test("ignores non-path env values that namedPath rejects and hides values when a real file fails", () => {
    expect(() =>
      look({ BIND: "::ffff:127.0.0.1", SCOPE: "/api:read", PREFIX: "app:cache/" }, "project"),
    ).not.toThrow();

    const outsideDir = join(base, "outside-secret-dir");
    const outsideFile = join(outsideDir, "secret-target.js");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(outsideFile, "1");
    const secretVal = "../outside-secret-dir/secret-target.js";
    let caught: Error | null = null;
    try {
      look({ MY_CFG: secretVal }, "project");
    } catch (e) {
      caught = e as Error;
    }
    expect(caught?.message).toBe("variable MY_CFG names a file that cannot be checked");
    expect(caught?.message).not.toContain(secretVal);
    expect(caught?.message).not.toContain("secret-target");
  });

  test("for user items only hashes env files in loader variables and accepts relative paths", () => {
    const dbFile = join(proj, "app.db");
    const preload = join(proj, "preload.js");
    writeFileSync(dbFile, "v1");
    const dbBefore = look({ DB_PATH: dbFile }, "user").hash;
    writeFileSync(dbFile, "v2");
    expect(look({ DB_PATH: dbFile }, "user").hash).toBe(dbBefore);

    writeFileSync(preload, "1");
    const optBefore = look({ NODE_OPTIONS: `--require=${preload}` }, "user").hash;
    writeFileSync(preload, "2");
    expect(look({ NODE_OPTIONS: `--require=${preload}` }, "user").hash).not.toBe(optBefore);

    expect(() => look({ DATA_DIR: "./data" }, "user")).not.toThrow();
  });

  test("hashes extensionless and quoted semicolon loader paths and accepts non-path preloads", () => {
    const spaceDir = join(base, "dir with spaces");
    const semiDir = join(base, "dir;semi");
    mkdirSync(spaceDir, { recursive: true });
    mkdirSync(semiDir, { recursive: true });
    const noExt = join(spaceDir, "preload-noext.js");
    const semi = join(semiDir, "preload.js");
    writeFileSync(noExt, "v1");
    writeFileSync(semi, "v1");

    const cases: Array<{ env: Record<string, string>; file: string }> = [
      { env: { NODE_OPTIONS: `--require "${noExt.replace(/\.js$/, "")}"` }, file: noExt },
      { env: { BUN_OPTIONS: `--preload "${noExt.replace(/\.js$/, "")}"` }, file: noExt },
      { env: { NODE_OPTIONS: `--require "${semi}"` }, file: semi },
      { env: { BUN_OPTIONS: `--preload="${semi}"` }, file: semi },
    ];
    if (process.platform !== "win32") {
      const colonDir = join(base, "dir:colon");
      mkdirSync(colonDir, { recursive: true });
      const colon = join(colonDir, "preload.js");
      writeFileSync(colon, "v1");
      cases.push({ env: { NODE_OPTIONS: `--require "${colon}"` }, file: colon });
    }
    for (const c of cases) {
      writeFileSync(c.file, "v1");
      const first = look(c.env, "user");
      writeFileSync(c.file, "v2");
      const second = look(c.env, "user");
      expect(second.hash).not.toBe(first.hash);
      writeFileSync(c.file, "v1");
    }

    expect(() => look({ NODE_OPTIONS: "-r ts-node/register" }, "user")).not.toThrow();
    expect(() => look({ BUN_OPTIONS: "--preload ts-node/register" }, "user")).not.toThrow();
  });

  test("a loader variable naming an existing folder warns once without hashing the folder", () => {
    const lib = join(proj, "lib");
    mkdirSync(lib, { recursive: true });
    const helper = join(lib, "helper.js");
    writeFileSync(helper, "module.exports = 1;\n");
    const first = look({ NODE_PATH: lib }, "user");
    expect(first.warnings).toHaveLength(1);
    expect(first.warnings[0]).toStartWith("variable NODE_PATH can load extra code or settings");
    expect(first.warnings[0]).toContain("lib");
    expect(first.warnings[0]).toContain("not covered");
    writeFileSync(helper, "module.exports = 2;\n");
    const second = look({ NODE_PATH: lib }, "user");
    expect(second.hash).toBe(first.hash);
    expect(second.pins.some((p) => p.includes("helper.js"))).toBe(false);
  });

  test("parses quoted and escaped paths with spaces in env values and rejects unclosed quotes", () => {
    const spaceDir = join(base, "dir with spaces");
    mkdirSync(spaceDir, { recursive: true });
    const preload = join(spaceDir, "preload.js");
    const preloadUrl = pathToFileURL(preload).href;

    const forms = [
      `--require "${preload}"`,
      `--require="${preload}"`,
      `--require '${preload}'`,
      `--import "${preloadUrl}"`,
      `--import="${preloadUrl}"`,
      `"--require \\"${preload}\\""`,
    ];
    for (const nodeOpts of forms) {
      writeFileSync(preload, "v1");
      const first = look({ NODE_OPTIONS: nodeOpts }, "user");
      expect(first.pins.some((p) => p.includes("preload.js"))).toBe(true);
      writeFileSync(preload, "v2");
      const second = look({ NODE_OPTIONS: nodeOpts }, "user");
      expect(second.hash).not.toBe(first.hash);
    }

    for (const bad of [`--require "${preload}`, `--require '${preload}`, `--require="${preload}`]) {
      expect(() => look({ NODE_OPTIONS: bad }, "user")).toThrow("unclosed quote");
    }

    expect(() => look({ MSG: "don't stop" }, "project")).not.toThrow();
    expect(() => look({ DB_PASSWORD: 'a"b', NOTE: "the boys' room" }, "project")).not.toThrow();

    const quoteName = join(proj, "it'.js");
    writeFileSync(quoteName, "v1");
    const literal = `--require ${quoteName} --title 'x`;
    const beforeQuote = look({ NODE_OPTIONS: literal }, "user").hash;
    writeFileSync(quoteName, "v2");
    expect(look({ NODE_OPTIONS: literal }, "user").hash).not.toBe(beforeQuote);

    const plainPreload = join(proj, "preload.js");
    writeFileSync(plainPreload, "plain-v1");
    const unquoted = look({ NODE_OPTIONS: `--require ${plainPreload}` }, "user");
    expect(Object.keys(unquoted.parts).some((k) => k.includes('"') || k.includes("'"))).toBe(false);
    expect(unquoted.pins.filter((p) => p.includes("preload.js"))).toHaveLength(1);
    const sameUnquoted = look({ NODE_OPTIONS: `--require ${plainPreload}` }, "user");
    expect(sameUnquoted.hash).toBe(unquoted.hash);
  });
});
