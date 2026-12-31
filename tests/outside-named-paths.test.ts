import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { pathToFileURL } from "node:url";
import { readHookConfig } from "../src/config/hooks.ts";
import { parseMcpConfig } from "../src/config/mcp.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { itemCard } from "../src/outside/card.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem, type OutsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;
beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "outside-named-paths-")));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

let count = 0;
interface Work { root: string; project: string; state: string; script: string; program: string }
function work(): Work {
  const root = join(base, `w${++count}`);
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project, { recursive: true });
  mkdirSync(state, { recursive: true });
  const script = join(root, "main.js");
  writeFileSync(script, "process.exit(0);\n");
  const program = join(root, "program.bin");
  writeFileSync(program, "program\n");
  return { root, project, state, script, program };
}
const slash = (p: string): string => p.replaceAll("\\", "/");

function make(w: Work, kind: "hook" | "mcp-server", layer: "user" | "project", env: Record<string, string>, extra: Record<string, unknown> = {}): OutsideItem {
  const raw = { ...(kind === "hook" ? { job: "notify" } : {}), command: w.program, args: [w.script], env, ...extra };
  const source = layer === "user" ? { layer, definedIn: "config.json" } : { layer, definedIn: "config.json", projectRoot: w.project };
  return outsideItem(kind, "named", raw, source);
}

function seen(w: Work, kind: "hook" | "mcp-server", layer: "user" | "project", env: Record<string, string>, opts: { env?: NodeJS.ProcessEnv; extra?: Record<string, unknown> } = {}) {
  return inspectItem(make(w, kind, layer, env, opts.extra), { projectRoot: w.project, env: opts.env ?? {} });
}

function warningFor(what: string, label: string): string {
  return `${what} names ${label}, which can change without a new question; list it under code to have it checked`;
}

const cardFor = (w: Work, item: OutsideItem, env: NodeJS.ProcessEnv = {}) =>
  itemCard(item, new OutsideApprovals(w.state), { projectRoot: w.project, env });

describe("invented variables cover code files and name everything else", () => {
  test("a folder variable is named on the card and its changes do not ask again", () => {
    for (const kind of ["hook", "mcp-server"] as const) {
      for (const layer of ["user", "project"] as const) {
        const w = work();
        const lib = join(w.root, "plugins");
        mkdirSync(lib);
        writeFileSync(join(lib, "one.js"), "1");
        const env = { MY_PLUGINS: lib };
        const first = seen(w, kind, layer, env);
        expect(first.warnings).toEqual([warningFor("variable MY_PLUGINS", slash(lib))]);
        expect(first.parts[`not covered ${slash(lib)}`]).toBe("not covered");
        const card = cardFor(w, make(w, kind, layer, env));
        expect(card.lines).toContain(`Warning: ${warningFor("variable MY_PLUGINS", slash(lib))}`);
        writeFileSync(join(lib, "one.js"), "2");
        expect(seen(w, kind, layer, env).hash).toBe(first.hash);
      }
    }
  });

  test("a code file named by any variable is hashed as code in every layer and kind", () => {
    for (const kind of ["hook", "mcp-server"] as const) {
      for (const layer of ["user", "project"] as const) {
        const w = work();
        const plugin = join(w.root, "plugin.js");
        writeFileSync(plugin, "module.exports = 1;\n");
        const env = { MY_PLUGIN: plugin };
        const first = seen(w, kind, layer, env);
        expect(first.warnings).toEqual([]);
        expect(first.parts[`file ${slash(plugin)}`]).toBeDefined();
        writeFileSync(plugin, "module.exports = 2;\n");
        const second = seen(w, kind, layer, env);
        expect(second.hash).not.toBe(first.hash);
        expect(second.codeHash).not.toBe(first.codeHash);
      }
    }
  });

  test("a user's data file is named, not hashed; a project's data file is still hashed", () => {
    for (const kind of ["hook", "mcp-server"] as const) {
      const w = work();
      const data = join(w.root, "app.db");
      writeFileSync(data, "one\n");
      const env = { DB_FILE: data };
      for (const layer of ["user", "project"] as const) {
        writeFileSync(data, `${layer}-one\n`);
        const first = seen(w, kind, layer, env);
        writeFileSync(data, `${layer}-two\n`);
        const second = seen(w, kind, layer, env);
        if (layer === "user") {
          expect(first.warnings).toEqual([warningFor("variable DB_FILE", slash(data))]);
          expect(first.parts[`not covered ${slash(data)}`]).toBe("not covered");
          expect(second.hash).toBe(first.hash);
          expect(cardFor(w, make(w, kind, layer, env)).lines).toContain(`Warning: ${warningFor("variable DB_FILE", slash(data))}`);
        } else {
          expect(first.warnings).toEqual([]);
          expect(second.hash).not.toBe(first.hash);
        }
      }
    }
  });

  test("a missing path with an existing parent is named; a data file or folder created there later keeps the user hash", () => {
    const w = work();
    const parent = join(w.root, "data");
    mkdirSync(parent);
    const data = join(parent, "later.db");
    const first = seen(w, "mcp-server", "user", { DB_FILE: data });
    expect(first.warnings).toEqual([warningFor("variable DB_FILE", slash(data))]);
    writeFileSync(data, "new\n");
    expect(seen(w, "mcp-server", "user", { DB_FILE: data }).hash).toBe(first.hash);
    const folder = join(parent, "later-dir");
    const beforeFolder = seen(w, "mcp-server", "user", { CACHE: folder });
    expect(beforeFolder.warnings).toEqual([warningFor("variable CACHE", slash(folder))]);
    mkdirSync(folder);
    expect(seen(w, "mcp-server", "user", { CACHE: folder }).hash).toBe(beforeFolder.hash);
    const code = join(parent, "later.js");
    const beforeCode = seen(w, "mcp-server", "user", { PLUGIN: code });
    writeFileSync(code, "export {};\n");
    expect(seen(w, "mcp-server", "user", { PLUGIN: code }).hash).not.toBe(beforeCode.hash);
  });

  test("a missing path at a drive or file system root adds nothing", () => {
    const w = work();
    const atRoot = join(parse(w.root).root, `koichi-v1-missing-${count}`);
    const got = seen(w, "mcp-server", "user", { BASE_PATH: atRoot });
    expect(got.warnings).toEqual([]);
    expect(Object.keys(got.parts).some((key) => key.startsWith("not covered"))).toBe(false);
  });

  test("ports, words, https addresses and NODE_ENV=test with a ./test folder add nothing", () => {
    const w = work();
    mkdirSync(join(w.project, "test"));
    writeFileSync(join(w.project, "test", "x.txt"), "x");
    const env = {
      PORT: "3000",
      MODE: "production",
      NODE_ENV: "test",
      ADDRESS: "https://example.test/some/file.js",
      LIST: "https://example.test/a;/b",
    };
    for (const layer of ["user", "project"] as const) {
      const got = seen(w, "mcp-server", layer, env);
      expect(got.warnings).toEqual([]);
      expect(Object.keys(got.parts).some((key) => key.startsWith("not covered"))).toBe(false);
    }
  });
});

describe("path forms, missing relatives and unusual paths", () => {
  test("quotes, --flag=path, --flag path, JSON text, file URLs and Lua templates name the right paths", () => {
    const w = work();
    const space = join(w.root, "dir with spaces");
    mkdirSync(space);
    writeFileSync(join(space, "code.js"), "1\n");
    const lib = join(w.root, "lib");
    mkdirSync(lib);
    writeFileSync(join(lib, "a.js"), "1\n");
    const cases: Array<[string, string, string]> = [
      ["QUOTED", `"${space}/code.js"`, `${slash(space)}/code.js`],
      ["FLAG_QUOTED", `--config="${space}/code.js"`, `${slash(space)}/code.js`],
      ["FLAG_EQ", `--config=${lib}/a.js`, `${slash(lib)}/a.js`],
      ["FLAG_SPACE", `--config ${lib}/a.js`, `${slash(lib)}/a.js`],
      ["JSON_TEXT", JSON.stringify({ paths: [`${space}/code.js`] }), `${slash(space)}/code.js`],
      ["FILE_URL", pathToFileURL(join(space, "code.js")).href, `${slash(space)}/code.js`],
      ["LUA_PATH", `${lib}/?.lua;${lib}/?/init.lua;;`, slash(lib)],
    ];
    for (const [name, value, label] of cases) {
      for (const layer of ["user", "project"] as const) {
        const got = seen(w, "mcp-server", layer, { [name]: value });
        if (name === "LUA_PATH") {
          expect(got.warnings).toEqual([]);
          expect(got.parts[`file ${label}/a.js`]).toBeDefined();
        } else {
          expect(got.parts[`file ${label}`], name).toBeDefined();
          expect(got.warnings, name).toEqual([]);
        }
      }
    }
    const lua = seen(w, "mcp-server", "user", { LUA_PATH: cases[6]![1] });
    writeFileSync(join(lib, "a.js"), "2\n");
    expect(seen(w, "mcp-server", "user", { LUA_PATH: cases[6]![1] }).hash).not.toBe(lua.hash);
  });

  test("a project relative folder with a slash counts while it exists; one made later asks once", () => {
    const w = work();
    const folder = join(w.project, "lib", "plugins");
    const env = { PLUGINS: "lib/plugins" };
    const before = seen(w, "mcp-server", "project", env);
    expect(before.warnings).toEqual([]);
    expect(Object.keys(before.parts).some((key) => key.startsWith("not covered"))).toBe(false);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "x.js"), "1\n");
    const after = seen(w, "mcp-server", "project", env);
    expect(after.warnings).toEqual([warningFor("variable PLUGINS", "lib/plugins")]);
    expect(after.parts["not covered lib/plugins"]).toBe("not covered");
    expect(after.hash).not.toBe(before.hash);
    writeFileSync(join(folder, "y.js"), "1\n");
    expect(seen(w, "mcp-server", "project", env).hash).toBe(after.hash);
  });

  test("a missing relative path starting with ./ is named only when its parent folder exists", () => {
    const w = work();
    const got = seen(w, "mcp-server", "project", { DATA: "./gone.db" });
    expect(got.warnings).toEqual([warningFor("variable DATA", "gone.db")]);
    const deep = seen(w, "mcp-server", "project", { DATA: "./no-such-dir/gone.db" });
    expect(deep.warnings).toEqual([]);
  });

  test("device, pipe, network and unreadable paths are named without a stat or hang", () => {
    const w = work();
    expect(seen(w, "mcp-server", "user", { ODD_PATH: "NUL" }).warnings).toEqual([]);
    const listed = seen(w, "mcp-server", "user", { ODD_PATH: `https://x.test/a;${slash(w.root)}` });
    expect(listed.warnings).toEqual([warningFor("variable ODD_PATH", slash(w.root))]);
    const values = ["\\\\.\\pipe\\x", ...(process.platform === "win32" ? ["C:\\logs\\NUL"] : []), "\\\\unreachable-host\\share\\file.db"];
    for (const value of values) {
      const got = seen(w, "mcp-server", "user", { ODD_PATH: value });
      expect(got.warnings, value).toEqual([warningFor("variable ODD_PATH", slash(value).replace(/^\/\/\//, "//./"))]);
    }
    if (process.platform !== "win32") {
      const locked = join(w.root, "locked.db");
      const lockedCode = join(w.root, "locked.js");
      writeFileSync(locked, "data\n");
      writeFileSync(lockedCode, "code\n");
      chmodSync(locked, 0o000);
      chmodSync(lockedCode, 0o000);
      try {
        const got = seen(w, "mcp-server", "user", { LOCKED: locked });
        expect(got.warnings).toEqual([warningFor("variable LOCKED", slash(locked))]);
        const gotCode = seen(w, "mcp-server", "user", { LOCKED_CODE: lockedCode });
        expect(gotCode.warnings).toEqual([warningFor("variable LOCKED_CODE", slash(lockedCode))]);
      } finally {
        chmodSync(locked, 0o644);
        chmodSync(lockedCode, 0o644);
      }
    }
  });

  test("a very large user data file is only named and stays fast", () => {
    const w = work();
    const huge = join(w.root, "huge.db");
    writeFileSync(huge, "x");
    truncateSync(huge, 70 * 1024 * 1024);
    const started = Date.now();
    const got = seen(w, "mcp-server", "user", { HUGE: huge });
    expect(got.warnings).toEqual([warningFor("variable HUGE", slash(huge))]);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("the seven code folder variables", () => {
  const names = ["GEM_PATH", "GEM_HOME", "LUA_PATH", "PSMODULEPATH", "PYTHONUSERBASE", "PHP_INI_SCAN_DIR", "VIRTUAL_ENV"];
  test("a named folder is hashed as code in user and project items and changes on add, change and remove", () => {
    for (const name of names) {
      for (const layer of ["user", "project"] as const) {
        const w = work();
        const lib = join(w.root, "lib");
        mkdirSync(lib);
        writeFileSync(join(lib, "a.js"), "1\n");
        writeFileSync(join(lib, "b.js"), "1\n");
        const env = { [name]: lib };
        const first = seen(w, "hook", layer, env);
        expect(first.warnings, name).toEqual([]);
        expect(first.parts[`file ${slash(lib)}/a.js`], name).toBeDefined();
        writeFileSync(join(lib, "a.js"), "2\n");
        const changed = seen(w, "hook", layer, env);
        expect(changed.hash, name).not.toBe(first.hash);
        writeFileSync(join(lib, "c.js"), "1\n");
        const added = seen(w, "hook", layer, env);
        expect(added.hash, name).not.toBe(changed.hash);
        rmSync(join(lib, "b.js"));
        const removed = seen(w, "hook", layer, env);
        expect(removed.hash, name).not.toBe(added.hash);
      }
    }
  });

  test("a folder that cannot be hashed is only named, and a project item still works", () => {
    const w = work();
    const lib = join(w.root, "huge");
    mkdirSync(lib);
    for (let i = 0; i < 2001; i++) writeFileSync(join(lib, `f${i}.js`), "0");
    for (const layer of ["user", "project"] as const) {
      const got = seen(w, "mcp-server", layer, { GEM_HOME: lib });
      expect(got.warnings).toEqual([warningFor("variable GEM_HOME", slash(lib))]);
      expect(Object.keys(got.parts).some((key) => key.startsWith(`file ${slash(lib)}/`))).toBe(false);
    }
  });

  test("they are allowed in project items without the loader refusal", () => {
    const w = work();
    const lib = join(w.root, "lib");
    mkdirSync(lib);
    writeFileSync(join(lib, "x.js"), "1\n");
    expect(() => seen(w, "hook", "project", { VIRTUAL_ENV: lib })).not.toThrow();
    expect(() => seen(w, "mcp-server", "project", { LUA_PATH: `${lib}/?.lua;;` })).not.toThrow();
  });
});

describe("references, folder arguments and the card", () => {
  test("${NAME} is filled only to find paths; labels stay as written and a secret value stays hidden", () => {
    const w = work();
    const lib = join(w.root, "lib");
    const plugins = join(lib, "plugins");
    mkdirSync(plugins, { recursive: true });
    const code = join(lib, "plugin.js");
    writeFileSync(code, "1\n");
    const data = join(lib, "data.db");
    writeFileSync(data, "1\n");
    const image = join(w.root, "private-folder");
    mkdirSync(image);
    const db = join(image, "app.db");
    writeFileSync(db, "1\n");
    const hidden = ["fake", "value", "4321"].join("-");
    const env = {
      FOLDER: "${MY_LIB}/plugins",
      CODE: "${MY_CODE}",
      DATA: "${MY_DATA}",
      DB: "${PRIVATE_DIR}/app.db",
      NOT_A_PATH: hidden,
    };
    const refEnv = { MY_LIB: lib, MY_CODE: code, MY_DATA: data, PRIVATE_DIR: image };
    const first = seen(w, "mcp-server", "user", env, { env: refEnv });
    expect(first.warnings).toEqual([
      warningFor("variable FOLDER", "${MY_LIB}/plugins"),
      warningFor("variable DATA", "${MY_DATA}"),
      warningFor("variable DB", "${PRIVATE_DIR}/app.db"),
    ]);
    expect(first.parts["file ${MY_CODE}"]).toBeDefined();
    expect(first.parts["not covered ${MY_LIB}/plugins"]).toBe("not covered");
    const text = JSON.stringify({ parts: first.parts, pins: first.pins, warnings: first.warnings });
    for (const value of [lib, code, data, image, hidden]) expect(text).not.toContain(value);
    writeFileSync(code, "2\n");
    expect(seen(w, "mcp-server", "user", env, { env: refEnv }).hash).not.toBe(first.hash);
    const cardText = cardFor(w, make(w, "mcp-server", "user", env), refEnv).lines.join("\n");
    expect(cardText).toContain(`Warning: ${warningFor("variable FOLDER", "${MY_LIB}/plugins")}`);
    expect(cardText).toContain(`Warning: ${warningFor("variable DB", "${PRIVATE_DIR}/app.db")}`);
    expect(cardText).not.toContain(hidden);
    expect(cardText).not.toContain(image);
    if (process.platform !== "win32") {
      const locked = join(image, "locked.js");
      writeFileSync(locked, "code\n");
      chmodSync(locked, 0o000);
      try {
        let caught: Error | null = null;
        try {
          seen(w, "mcp-server", "project", { BAD: "${PRIVATE_DIR}/locked.js" }, { env: refEnv });
        } catch (e) {
          caught = e as Error;
        }
        expect(caught?.message).toBe("variable BAD names a file that cannot be checked");
      } finally {
        chmodSync(locked, 0o644);
      }
    }
  });

  test("a folder argument is named for a hook and a project server, not for a user's own server", () => {
    const w = work();
    const folder = join(w.root, "logs");
    mkdirSync(folder);
    const hookItem = make(w, "hook", "user", {}, { args: [w.script, folder] });
    const hook = inspectItem(hookItem, { projectRoot: w.project });
    expect(hook.warnings).toContain(warningFor("argument 2", slash(folder)));
    expect(hook.parts[`not covered ${slash(folder)}`]).toBe("not covered");
    expect(cardFor(w, hookItem).lines).toContain(`Warning: ${warningFor("argument 2", slash(folder))}`);

    const projectItem = make(w, "mcp-server", "project", {}, { args: [w.script, folder] });
    const project = inspectItem(projectItem, { projectRoot: w.project });
    expect(project.warnings).toContain(warningFor("argument 2", slash(folder)));
    expect(project.parts[`not covered ${slash(folder)}`]).toBe("not covered");

    const userItem = make(w, "mcp-server", "user", {}, { args: [w.script, folder] });
    const user = inspectItem(userItem, { projectRoot: w.project });
    expect(user.warnings).toEqual([]);
    expect(user.parts[`not covered ${slash(folder)}`]).toBeUndefined();
    expect(user.dataFiles).toContain(slash(folder));
  });

  test("an approval without the new part asks again and the changed line reads plainly", () => {
    const w = work();
    const data = join(w.root, "store.db");
    writeFileSync(data, "1\n");
    const item = make(w, "mcp-server", "user", { DB_FILE: data });
    const now = inspectItem(item, { projectRoot: w.project, env: {} });
    const oldParts = { ...now.parts };
    delete oldParts[`not covered ${slash(data)}`];
    const sorted: Record<string, string> = {};
    for (const key of Object.keys(oldParts).sort()) sorted[key] = oldParts[key]!;
    const oldHash = sha256Hex(JSON.stringify({ kind: "mcp-server", name: "named", owner: "user", parts: sorted }));
    const approvals = new OutsideApprovals(w.state);
    approvals.approve(item, { ...now, hash: oldHash, parts: oldParts }, person);
    const card = itemCard(item, approvals, { projectRoot: w.project, env: {} });
    expect(card.state).toBe("changed");
    expect(card.lines.some((line) => line.includes("Changed since your last yes:") && line.includes(`not covered ${slash(data)}`))).toBe(true);
    expect(card.lines).toContain(`Warning: ${warningFor("variable DB_FILE", slash(data))}`);
  });
});

describe("every caller computes the same hash and launch fills from the same source", () => {
  test("card, inspect, approve, start and recheck agree and the program receives the filled value", async () => {
    const w = work();
    const lib = join(w.root, "lib");
    mkdirSync(lib);
    const plugin = join(lib, "plugin.js");
    configurePlugin(plugin);
    const old = process.env.NAMED_PATHS_TEST_LIB;
    process.env.NAMED_PATHS_TEST_LIB = lib;
    const item = outsideItem(
      "mcp-server",
      "named",
      { command: process.execPath, args: [w.script, w.script], env: { MY_PLUGIN: "${NAMED_PATHS_TEST_LIB}/plugin.js" } },
      { layer: "user", definedIn: "config.json" },
    );
    const scriptProbe = outsideItem(
      "mcp-server",
      "probe",
      { command: process.execPath, args: [join(w.root, "probe.js")], env: { MY_PLUGIN: "${NAMED_PATHS_TEST_LIB}/plugin.js" } },
      { layer: "user", definedIn: "config.json" },
    );
    writeFileSync(join(w.root, "probe.js"), "process.stdout.write(process.env.MY_PLUGIN || '');\n");
    const approvals = new OutsideApprovals(w.state);
    const launcher = new OutsideLauncher({ stateDir: w.state, approvals, env: { ...process.env, NAMED_PATHS_TEST_LIB: lib } });
    try {
      const direct = inspectItem(item, { projectRoot: w.project, env: process.env });
      const card = itemCard(item, approvals, { projectRoot: w.project });
      expect(card.hash).toBe(direct.hash);
      const viaLauncher = launcher.inspectNow(item, w.project);
      expect(viaLauncher.hash).toBe(direct.hash);
      approvals.approve(item, viaLauncher, person);
      expect(launcher.approvedNow(item, w.project).hash).toBe(direct.hash);
      expect(launcher.stillApproved(item, w.project, viaLauncher.hash, viaLauncher.codeHash!)).toBe(true);
      const probeDirect = inspectItem(scriptProbe, { projectRoot: w.project, env: { ...process.env, NAMED_PATHS_TEST_LIB: lib } });
      const probe = launcher.inspectNow(scriptProbe, w.project);
      expect(probe.hash).toBe(probeDirect.hash);
      approvals.approve(scriptProbe, probe, person);
      const ran = await launcher.run(scriptProbe, { sessionId: "s1", projectRoot: w.project });
      expect(ran.stdout).toBe(`${lib}/plugin.js`);
      expect(launcher.stillApproved(scriptProbe, w.project, probe.hash, probe.codeHash!)).toBe(true);
      writeFileSync(plugin, "module.exports = 2;\n");
      expect(launcher.stillApproved(scriptProbe, w.project, probe.hash, probe.codeHash!)).toBe(false);
    } finally {
      await launcher.close();
      if (old === undefined) delete process.env.NAMED_PATHS_TEST_LIB;
      else process.env.NAMED_PATHS_TEST_LIB = old;
    }
  });
});

function configurePlugin(path: string): void {
  writeFileSync(path, "module.exports = 1;\n");
}

describe("the code setting", () => {
  test("covers files and folders as code, silences the warning and asks on change, add and remove", () => {
    for (const kind of ["hook", "mcp-server"] as const) {
      for (const layer of ["user", "project"] as const) {
        const w = work();
        const lib = join(w.project, "lib");
        mkdirSync(lib);
        writeFileSync(join(lib, "a.js"), "1\n");
        writeFileSync(join(lib, "b.js"), "1\n");
        const extra = { code: [layer === "project" ? "./lib" : lib] };
        const env = { MY_PLUGINS: layer === "project" ? "lib" : lib };
        const first = seen(w, kind, layer, env, { extra });
        expect(first.warnings, `${kind} ${layer}`).toEqual([]);
        expect(Object.keys(first.parts).some((key) => key.startsWith("not covered")), `${kind} ${layer}`).toBe(false);
        expect(first.parts[`file ${layer === "project" ? "lib" : slash(lib)}/a.js`]).toBeDefined();
        writeFileSync(join(lib, "a.js"), "2\n");
        const changed = seen(w, kind, layer, env, { extra });
        expect(changed.hash).not.toBe(first.hash);
        expect(changed.codeHash).not.toBe(first.codeHash);
        writeFileSync(join(lib, "c.js"), "1\n");
        const added = seen(w, kind, layer, env, { extra });
        expect(added.hash).not.toBe(changed.hash);
        rmSync(join(lib, "b.js"));
        expect(seen(w, kind, layer, env, { extra }).hash).not.toBe(added.hash);
      }
    }
  });

  test("a single code file and a folder argument inside it are covered without a warning", () => {
    const w = work();
    const lib = join(w.root, "lib");
    mkdirSync(lib);
    const plugin = join(lib, "plugin.js");
    writeFileSync(plugin, "1\n");
    const single = make(w, "hook", "user", { PLUGIN: plugin }, { code: [plugin] });
    const singleSeen = inspectItem(single, { projectRoot: w.project });
    expect(singleSeen.warnings).toEqual([]);
    expect(singleSeen.parts[`file ${slash(plugin)}`]).toBeDefined();
    writeFileSync(plugin, "2\n");
    expect(inspectItem(single, { projectRoot: w.project }).hash).not.toBe(singleSeen.hash);

    writeFileSync(plugin, "1\n");
    const item = make(w, "hook", "user", { PLUGIN: plugin }, { code: [lib], args: [w.script, lib] });
    const first = inspectItem(item, { projectRoot: w.project });
    expect(first.warnings).toEqual([]);
    expect(first.parts[`file ${slash(plugin)}`]).toBeDefined();
    expect(first.parts["path " + slash(lib)]).toBe("folder");
    expect(first.parts[`not covered ${slash(lib)}`]).toBeUndefined();
    writeFileSync(plugin, "2\n");
    const second = inspectItem(item, { projectRoot: w.project });
    expect(second.hash).not.toBe(first.hash);
    expect(second.codeHash).not.toBe(first.codeHash);
  });

  test("a missing, malformed or too large code path makes the item broken with a plain message", () => {
    const w = work();
    const missing = join(w.root, "missing.js");
    for (const kind of ["hook", "mcp-server"] as const) {
      const gone = make(w, kind, "user", {}, { code: [missing] });
      let caught: Error | null = null;
      try {
        inspectItem(gone, { projectRoot: w.project });
      } catch (e) {
        caught = e as Error;
      }
      expect(caught?.message).toContain("code path");
      expect(caught?.message).toContain("was not found");
      const card = cardFor(w, gone);
      expect(card.state).toBe("broken");
      expect(card.lines.some((line) => line.startsWith("Cannot start:") && line.includes("was not found"))).toBe(true);
    }
    const huge = join(w.root, "huge.js");
    writeFileSync(huge, "x");
    truncateSync(huge, 70 * 1024 * 1024);
    for (const kind of ["hook", "mcp-server"] as const) {
      for (const layer of ["user", "project"] as const) {
        expect(() => inspectItem(make(w, kind, layer, {}, { code: [huge] }), { projectRoot: w.project })).toThrow("larger than 64 MB");
      }
    }
    for (const bad of [[], ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "u"], "x", [""]]) {
      expect(() => inspectItem(make(w, "hook", "user", {}, { code: bad }), { projectRoot: w.project })).toThrow("code");
    }
  });

  test("code is refused for script hooks and url servers", () => {
    const w = work();
    const script = join(w.root, "decide.js");
    writeFileSync(script, "function decide() { return true; }\n");
    const scriptItem = outsideItem("hook", "auto", { job: "auto-approve", script, code: [script] }, { layer: "user", definedIn: "config.json" });
    expect(() => inspectItem(scriptItem, { projectRoot: w.project })).toThrow("script hook");
    const urlItem = outsideItem("mcp-server", "remote", { url: "https://example.test/mcp", code: [script] }, { layer: "user", definedIn: "config.json" });
    expect(() => inspectItem(urlItem, { projectRoot: w.project })).toThrow("url server");
  });

  test("hook and mcp config accept code and report bad values", () => {
    const w = work();
    const lib = join(w.root, "lib");
    mkdirSync(lib);
    const userPath = join(w.root, "config.json");
    writeFileSync(userPath, JSON.stringify({ hooks: {
      good: { job: "notify", command: "node", code: [lib] },
      bad: { job: "notify", command: "node", code: [] },
      auto: { job: "auto-approve", script: w.script, code: [lib] },
    } }));
    const hooks = readHookConfig({ stateDir: w.state, projectRoot: w.project })!;
    expect(hooks.hooks.map((hook) => hook.item.name)).toEqual(["good"]);
    expect(hooks.hooks[0]!.item.settings["code"]).toEqual([lib]);
    expect(hooks.broken.find((entry) => entry.name === "bad")!.error).toContain("code");
    expect(hooks.broken.find((entry) => entry.name === "auto")!.error).toContain("code");

    const warnings: string[] = [];
    const mcp = parseMcpConfig("config.json", { servers: {
      good: { command: "node", code: [lib] },
      bad: { command: "node", code: [] },
      remote: { url: "https://example.test/mcp", code: [lib] },
    } }, warnings, "user");
    expect(mcp.servers.map((entry) => entry.item.name)).toEqual(["good"]);
    expect(mcp.servers[0]!.item.settings).toEqual({ code: [lib] });
    expect(mcp.errors).toHaveLength(2);
    expect(mcp.errors.every((line) => line.includes("code"))).toBe(true);
    expect(warnings).toEqual([]);
  });

  test("end to end: a changed file behind an invented variable or a code folder refuses the hook", async () => {
    const w = work();
    const lib = join(w.root, "lib");
    mkdirSync(lib);
    const plugin = join(lib, "plugin.js");
    writeFileSync(plugin, "module.exports = 1;\n");
    writeFileSync(w.script, "require(process.env.MY_PLUGIN);\n");
    const approvals = new OutsideApprovals(w.state);
    const launcher = new OutsideLauncher({ stateDir: w.state, approvals, env: {} });
    try {
      const byFile = outsideItem("hook", "loads-file", {
        job: "notify", command: process.execPath, args: [w.script], env: { MY_PLUGIN: plugin },
      }, { layer: "user", definedIn: "config.json" });
      const seenFile = launcher.inspectNow(byFile, w.project);
      approvals.approve(byFile, seenFile, person);
      expect((await launcher.run(byFile, { sessionId: "s1", projectRoot: w.project })).hash).toBe(seenFile.hash);
      writeFileSync(plugin, "module.exports = 2;\n");
      const failedFile = await launcher.run(byFile, { sessionId: "s1", projectRoot: w.project }).then(() => "no failure", (e: Error) => e.message);
      expect(failedFile).toContain("changed since it was approved");

      writeFileSync(plugin, "module.exports = 1;\n");
      writeFileSync(w.script, "require(process.env.PLUGIN_DIR + '/plugin.js');\n");
      const byFolder = outsideItem("hook", "loads-folder", {
        job: "notify", command: process.execPath, args: [w.script], env: { PLUGIN_DIR: lib }, code: [lib],
      }, { layer: "user", definedIn: "config.json" });
      const seenFolder = launcher.inspectNow(byFolder, w.project);
      expect(seenFolder.warnings).toEqual([]);
      approvals.approve(byFolder, seenFolder, person);
      expect((await launcher.run(byFolder, { sessionId: "s1", projectRoot: w.project })).hash).toBe(seenFolder.hash);
      writeFileSync(plugin, "module.exports = 3;\n");
      const failedFolder = await launcher.run(byFolder, { sessionId: "s1", projectRoot: w.project }).then(() => "no failure", (e: Error) => e.message);
      expect(failedFolder).toContain("changed since it was approved");
    } finally {
      await launcher.close();
    }
  });

  test("a warm code file cache still sees a covered file change", () => {
    const w = work();
    const lib = join(w.root, "lib");
    mkdirSync(lib);
    const plugin = join(lib, "plugin.js");
    writeFileSync(plugin, "1\n");
    const item = make(w, "mcp-server", "user", { PLUGIN: plugin }, { code: [lib] });
    const cache = new Map<string, { signature: string; digest: string }>();
    const first = inspectItem(item, { projectRoot: w.project, codeFileCache: cache });
    expect(cache.size).toBeGreaterThan(0);
    writeFileSync(plugin, "2\n");
    const warm = inspectItem(item, { projectRoot: w.project, codeFileCache: cache });
    const fresh = inspectItem(item, { projectRoot: w.project });
    expect(warm.codeHash).not.toBe(first.codeHash);
    expect(warm.codeHash).toBe(fresh.codeHash);
  });

  test("Python bytecode cache is turned off for PYTHONUSERBASE, VIRTUAL_ENV and code", async () => {
    const w = work();
    const lib = join(w.root, "lib");
    mkdirSync(lib);
    writeFileSync(join(lib, "p.js"), "1\n");
    writeFileSync(w.script, "process.stdout.write(JSON.stringify(process.env));\n");
    const approvals = new OutsideApprovals(w.state);
    const launcher = new OutsideLauncher({ stateDir: w.state, approvals, env: process.env });
    const runWith = async (name: string, env: Record<string, string>, code?: string[]): Promise<Record<string, string | undefined>> => {
      const item = outsideItem("mcp-server", name, {
        command: process.execPath, args: [w.script], env, ...(code ? { code } : {}),
      }, { layer: "user", definedIn: "config.json" });
      approvals.approve(item, launcher.inspectNow(item, w.project), person);
      const ran = await launcher.run(item, { sessionId: "s1", projectRoot: w.project });
      return JSON.parse(ran.stdout) as Record<string, string | undefined>;
    };
    try {
      expect((await runWith("userbase", { PYTHONUSERBASE: lib })).PYTHONDONTWRITEBYTECODE).toBe("1");
      expect((await runWith("venv", { VIRTUAL_ENV: lib })).PYTHONDONTWRITEBYTECODE).toBe("1");
      expect((await runWith("coded", {}, [lib])).PYTHONDONTWRITEBYTECODE).toBe("1");
      expect((await runWith("plain", {})).PYTHONDONTWRITEBYTECODE).toBeUndefined();
    } finally {
      await launcher.close();
    }
  });
});
