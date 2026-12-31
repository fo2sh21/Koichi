import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem, type Inspected } from "../src/outside/inspect.ts";
import { OutsideItemError, outsideItem, type OutsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const person: Approver = { clientId: "human-1", name: "owner", kind: "human", scopes: ["admin"] };

let base: string;
let fakeBin: string;

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "outside-loader-folders-")));
  fakeBin = join(base, "bin");
  mkdirSync(fakeBin);
  mkdirSync(join(base, "py-lib"));
  writeFileSync(join(fakeBin, "stub.js"), "// stub\n");
  const ext = process.platform === "win32" ? ".cmd" : "";
  const content = process.platform === "win32" ? `@echo off\nnode "%~dp0\\stub.js" %*\n` : "#!/bin/sh\nexit 0\n";
  writeFileSync(join(fakeBin, `node${ext}`), content, { mode: 0o755 });
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

interface Case {
  dir: string;
  project: string;
  lib: string;
  script: string;
}

function setup(): Case {
  const dir = mkdtempSync(join(base, "t-"));
  const project = join(dir, "project");
  const lib = join(project, "lib");
  mkdirSync(lib, { recursive: true });
  const script = join(project, "hook.js");
  writeFileSync(script, "process.exit(0);\n");
  return { dir, project, lib, script };
}

function labelOf(folder: string): string {
  return realpathSync.native(folder).replaceAll("\\", "/");
}

function makeItem(kind: "hook" | "mcp-server", c: Case, command: string, env: Record<string, string>): OutsideItem {
  const raw = { ...(kind === "hook" ? { job: "notify" } : {}), command, args: [c.script], env };
  return outsideItem(kind, "loader-test", raw, { layer: "user", definedIn: join(c.dir, "config.json") });
}

function inspect(
  kind: "hook" | "mcp-server",
  env: Record<string, string>,
  c: Case,
  opts: { codeFileCache?: Map<string, { signature: string; digest: string }> } = {},
): Inspected {
  return inspectItem(makeItem(kind, c, "node", env), { projectRoot: c.project, env: { PATH: fakeBin }, ...opts });
}

describe("loader folder contents in approvals", () => {
  test("NODE_PATH folder changes change the hash and codeHash, also with a warm cache", () => {
    const mutations: Array<[string, (lib: string) => void]> = [
      ["change", (lib) => writeFileSync(join(lib, "helper.js"), "module.exports = 222;\n")],
      ["add", (lib) => writeFileSync(join(lib, "added.js"), "module.exports = 3;\n")],
      ["remove", (lib) => rmSync(join(lib, "data.json"))],
      ["nested", (lib) => writeFileSync(join(lib, "nested", "deep.js"), "module.exports = 222;\n")],
      ["json", (lib) => writeFileSync(join(lib, "data.json"), '{"v":2,"changed":true}\n')],
    ];
    for (const [label, mutate] of mutations) {
      const c = setup();
      writeFileSync(join(c.lib, "helper.js"), "module.exports = 1;\n");
      mkdirSync(join(c.lib, "nested"));
      writeFileSync(join(c.lib, "nested", "deep.js"), "module.exports = 1;\n");
      writeFileSync(join(c.lib, "data.json"), '{"v":1}\n');
      const before = inspect("mcp-server", { NODE_PATH: c.lib }, c);
      const cache = new Map<string, { signature: string; digest: string }>();
      const warmBefore = inspect("mcp-server", { NODE_PATH: c.lib }, c, { codeFileCache: cache });
      expect(warmBefore.codeHash, label).toBe(before.codeHash);
      expect(cache.size, label).toBeGreaterThan(0);
      mutate(c.lib);
      const after = inspect("mcp-server", { NODE_PATH: c.lib }, c);
      const warmAfter = inspect("mcp-server", { NODE_PATH: c.lib }, c, { codeFileCache: cache });
      expect(after.hash, label).not.toBe(before.hash);
      expect(after.codeHash, label).not.toBe(before.codeHash);
      expect(warmAfter.codeHash, label).not.toBe(before.codeHash);
      expect(warmAfter.codeHash, label).toBe(after.codeHash);
      expect(after.warnings, label).toEqual(["variable NODE_PATH can load extra code or settings"]);
    }
  });

  test("two folders joined with path.delimiter are both covered", () => {
    const c = setup();
    const lib2 = join(c.project, "lib2");
    mkdirSync(lib2);
    writeFileSync(join(c.lib, "one.js"), "module.exports = 1;\n");
    writeFileSync(join(lib2, "two.js"), "module.exports = 1;\n");
    const env = { NODE_PATH: [c.lib, lib2].join(delimiter) };
    const before = inspect("mcp-server", env, c);
    expect(before.parts[`file ${labelOf(c.lib)}/one.js`]).toBeDefined();
    expect(before.parts[`file ${labelOf(lib2)}/two.js`]).toBeDefined();
    writeFileSync(join(lib2, "two.js"), "module.exports = 222;\n");
    const after = inspect("mcp-server", env, c);
    expect(after.hash).not.toBe(before.hash);
    expect(after.codeHash).not.toBe(before.codeHash);
    expect(after.warnings).toEqual(["variable NODE_PATH can load extra code or settings"]);
  });

  test("PATH and HOME folders are not hashed and keep the not covered warning", () => {
    for (const name of ["PATH", "HOME"]) {
      const c = setup();
      const helper = join(c.lib, "helper.js");
      writeFileSync(helper, "module.exports = 1;\n");
      const env = { [name]: c.lib };
      const first = inspect("mcp-server", env, c);
      expect(first.warnings, name).toEqual([
        `variable ${name} can load extra code or settings; files inside the folder ${labelOf(c.lib)} are not covered by this approval`,
      ]);
      expect(first.parts[`file ${labelOf(c.lib)}/helper.js`], name).toBeUndefined();
      writeFileSync(helper, "module.exports = 222;\n");
      const second = inspect("mcp-server", env, c);
      expect(second.hash, name).toBe(first.hash);
    }
  });

  test("too many files refuses a hook and leaves an mcp-server working with the warning", () => {
    const c = setup();
    for (let i = 0; i < 2001; i++) writeFileSync(join(c.lib, `f${i}.js`), "0");
    let caught: Error | null = null;
    try {
      inspect("hook", { NODE_PATH: c.lib }, c);
    } catch (e) {
      caught = e as Error;
    }
    const label = labelOf(c.lib);
    expect(caught).toBeInstanceOf(OutsideItemError);
    expect(caught?.message).toBe(
      `variable NODE_PATH names the folder ${label}, which cannot be checked: the folder has more than 2000 files`,
    );
    const server = inspect("mcp-server", { NODE_PATH: c.lib }, c);
    expect(server.warnings).toEqual([
      `variable NODE_PATH can load extra code or settings; files inside the folder ${label} are not covered by this approval`,
    ]);
    expect(Object.keys(server.parts).some((key) => key.startsWith(`file ${label}/`))).toBe(false);

    const ok = setup();
    writeFileSync(join(ok.lib, "helper.js"), "module.exports = 1;\n");
    const hook = inspect("hook", { NODE_PATH: ok.lib }, ok);
    expect(hook.warnings).toEqual(["variable NODE_PATH can load extra code or settings"]);
    expect(hook.parts[`file ${labelOf(ok.lib)}/helper.js`]).toBeDefined();
  });

  test("the same folder named by two variables works", () => {
    const c = setup();
    const helper = join(c.lib, "helper.js");
    writeFileSync(helper, "module.exports = 1;\n");
    const env = { NODE_PATH: c.lib, PYTHONPATH: c.lib };
    const first = inspect("mcp-server", env, c);
    expect(first.warnings).toEqual([
      "variable NODE_PATH can load extra code or settings",
      "variable PYTHONPATH can load extra code or settings",
    ]);
    expect(first.parts[`file ${labelOf(c.lib)}/helper.js`]).toBeDefined();
    writeFileSync(helper, "module.exports = 222;\n");
    const second = inspect("mcp-server", env, c);
    expect(second.hash).not.toBe(first.hash);
    expect(second.codeHash).not.toBe(first.codeHash);
  });

  test("a missing loader folder that appears later changes the hash", () => {
    const c = setup();
    const later = join(c.project, "later");
    const env = { NODE_PATH: later };
    const before = inspect("mcp-server", env, c);
    expect(Object.keys(before.parts).some((key) => key.endsWith("added.js"))).toBe(false);
    mkdirSync(later);
    writeFileSync(join(later, "added.js"), "module.exports = 1;\n");
    const after = inspect("mcp-server", env, c);
    expect(after.parts[`file ${labelOf(later)}/added.js`]).toBeDefined();
    expect(after.hash).not.toBe(before.hash);
    expect(after.codeHash).not.toBe(before.codeHash);
  });

  test("Python bytecode cache is turned off when a PYTHONPATH folder is set", async () => {
    const c = setup();
    writeFileSync(join(c.lib, "helper.py"), "VALUE = 1\n");
    writeFileSync(c.script, "process.stdout.write(JSON.stringify(process.env));\n");
    const stateDir = join(c.dir, "state");
    mkdirSync(stateDir);
    const approvals = new OutsideApprovals(stateDir);
    const launcher = new OutsideLauncher({ stateDir, approvals, env: process.env });
    const runWith = async (name: string, env: Record<string, string>): Promise<Record<string, string | undefined>> => {
      const item = outsideItem(
        "mcp-server",
        name,
        { command: process.execPath, args: [c.script], env },
        { layer: "user", definedIn: join(c.dir, "config.json") },
      );
      approvals.approve(item, launcher.inspectNow(item, c.project), person);
      const ran = await launcher.run(item, { sessionId: "s1", projectRoot: c.project });
      return JSON.parse(ran.stdout) as Record<string, string | undefined>;
    };
    try {
      expect((await runWith("with-path", { PYTHONPATH: c.lib })).PYTHONDONTWRITEBYTECODE).toBe("1");
      expect((await runWith("own-value", { PYTHONPATH: c.lib, PYTHONDONTWRITEBYTECODE: "0" })).PYTHONDONTWRITEBYTECODE).toBe("0");
      expect((await runWith("without-path", {})).PYTHONDONTWRITEBYTECODE).toBeUndefined();
      if (process.platform === "win32") {
        expect((await runWith("lower-case", { pythonpath: c.lib })).PYTHONDONTWRITEBYTECODE).toBe("1");
      }
    } finally {
      await launcher.close();
    }
  });

  test("end to end: changing a file in a NODE_PATH folder refuses the approved hook", async () => {
    const c = setup();
    writeFileSync(join(c.lib, "helper.js"), "module.exports = 1;\n");
    const item = makeItem("hook", c, process.execPath, { NODE_PATH: c.lib });
    const stateDir = join(c.dir, "state");
    mkdirSync(stateDir);
    const approvals = new OutsideApprovals(stateDir);
    const launcher = new OutsideLauncher({ stateDir, approvals, env: process.env });
    try {
      const first = launcher.inspectNow(item, c.project);
      approvals.approve(item, first, person);
      const ran = await launcher.run(item, { sessionId: "s1", projectRoot: c.project });
      expect(ran.hash).toBe(first.hash);
      writeFileSync(join(c.lib, "helper.js"), "module.exports = 222;\n");
      const failure = await launcher
        .run(item, { sessionId: "s1", projectRoot: c.project })
        .then(() => "no failure", (e: Error) => e.message);
      expect(failure).toContain("changed since it was approved");
    } finally {
      await launcher.close();
    }
  });
});
