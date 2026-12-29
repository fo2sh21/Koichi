import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { itemCard } from "../src/outside/card.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;
let project: string;
let bin: string;
let state: string;
let approvals: OutsideApprovals;

function writeStub(name: string): void {
  writeFileSync(join(bin, "stub.js"), "// stub\n");
  const ext = process.platform === "win32" ? ".cmd" : "";
  const content = process.platform === "win32" ? `@echo off\nnode "%~dp0\\stub.js" %*\n` : "#!/bin/sh\nexit 0\n";
  writeFileSync(join(bin, `${name}${ext}`), content, { mode: 0o755 });
}

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "outside-user-data-")));
  project = join(base, "project");
  bin = join(base, "bin");
  state = join(base, "state");
  mkdirSync(project);
  mkdirSync(bin);
  mkdirSync(state);
  for (const name of ["node", "npx"]) writeStub(name);
  approvals = new OutsideApprovals(state);
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

const env = () => ({ PATH: bin });

function userServer(name: string, args: string[], extra: Record<string, unknown> = {}) {
  return outsideItem("mcp-server", name, { command: "node", args, ...extra }, { layer: "user", definedIn: "config.json" });
}

function make(dir: string, files: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

describe("a user's own MCP server ignores data files named in its arguments", () => {
  test("changing or creating a data file leaves hash, parts, pins and the card approval unchanged", () => {
    const dir = make(join(base, "ignored"), {
      "main.mjs": "console.log('main');\n",
      "data.db": "rows\n",
    });
    const script = join(dir, "main.mjs");
    const data = join(dir, "data.db");
    const missing = join(dir, "later.log");
    const cache = join(dir, "cache");
    mkdirSync(cache);
    writeFileSync(join(cache, "one.bin"), "1\n");
    const item = userServer("mine", [script, "--db", data, "--log", missing, "--cache", cache]);
    const before = inspectItem(item, { projectRoot: project, env: env() });
    expect(Object.keys(before.parts)).toContain(`file ${script.replaceAll("\\", "/")}`);
    expect(Object.keys(before.parts).some((key) => ["data.db", "later.log", "cache"].some((name) => key.includes(name)))).toBe(false);
    expect(before.pins.some((pin) => ["data.db", "later.log", "cache"].some((name) => pin.includes(name)))).toBe(false);

    approvals.approve(item, before, person);
    const first = itemCard(item, approvals, { projectRoot: project, env: env() });
    expect(first.state).toBe("approved");
    const dataLine = first.lines.find((line) => line.startsWith("Data files that may change without asking again:"));
    expect(dataLine).toContain("data.db");
    expect(dataLine).toContain("later.log");
    expect(dataLine).toContain("cache");
    expect(first.lines.some((line) => line.startsWith("Fixed to:") && ["data.db", "later.log", "cache"].some((name) => line.includes(name)))).toBe(false);
    const stored = approvals.latest("mcp-server", "mine")!;
    expect(stored.pins.some((pin) => ["data.db", "later.log", "cache"].some((name) => pin.includes(name)))).toBe(false);
    expect(Object.keys(stored.parts).some((key) => ["data.db", "later.log", "cache"].some((name) => key.includes(name)))).toBe(false);

    writeFileSync(data, "more rows\n");
    writeFileSync(missing, "new log\n");
    writeFileSync(join(cache, "one.bin"), "2\n");
    writeFileSync(join(cache, "two.bin"), "3\n");
    const afterData = inspectItem(item, { projectRoot: project, env: env() });
    expect(afterData.hash).toBe(before.hash);
    expect(afterData.parts).toEqual(before.parts);
    expect(afterData.pins).toEqual(before.pins);
    const second = itemCard(item, approvals, { projectRoot: project, env: env() });
    expect(second.state).toBe("approved");
    expect(second.lines.some((line) => line.startsWith("Changed since your last yes:"))).toBe(false);

    writeFileSync(script, "console.log('changed');\n");
    const afterCode = inspectItem(item, { projectRoot: project, env: env() });
    expect(afterCode.hash).not.toBe(before.hash);
    expect(afterCode.codeHash).not.toBe(before.codeHash);
  });

  test("an item naming no data file has the same literal hash as before", () => {
    const item = userServer("plain", ["-e", "console.log(1)"]);
    const seen = inspectItem(item, { projectRoot: project, env: env() });
    expect(seen.hash).toBe("d32a30e9af32af2cc6afb961ba88d85222d4a7876f972e769e62656d868bfca1");
    expect(Object.keys(seen.parts).sort()).toEqual(["argument 1", "argument 2", "command"]);
    expect(seen.pins).toEqual([]);
    expect(seen.dataFiles).toBeUndefined();
  });

  test("loader variables, loaders, config files, scripts and local packages stay code", () => {
    const dir = make(join(base, "code"), {
      "main.mjs": "console.log('main');\n",
      "pre.mjs": "export {};\n",
      "settings.json": "{}\n",
      "data.json": "{}\n",
      "loader.cjs": "module.exports = {};\n",
    });
    const script = join(dir, "main.mjs");
    const pre = join(dir, "pre.mjs");
    const settings = join(dir, "settings.json");
    const data = join(dir, "data.json");
    const loader = join(dir, "loader.cjs");
    const item = userServer("coded", ["--import", pre, "--config", settings, script, "--data", data], {
      env: { NODE_OPTIONS: `--require ${loader}` },
    });
    const before = inspectItem(item, { projectRoot: project, env: env() });
    for (const file of ["main.mjs", "pre.mjs", "settings.json", "loader.cjs"]) {
      expect(Object.keys(before.parts).some((key) => key.includes(file))).toBe(true);
    }
    expect(Object.keys(before.parts).some((key) => key.includes("data.json"))).toBe(false);
    for (const [file, changed] of [
      ["main.mjs", "console.log('changed');\n"],
      ["pre.mjs", "export const x = 1;\n"],
      ["settings.json", "{\"a\":1}\n"],
      ["loader.cjs", "module.exports = { changed: true };\n"],
    ] as const) {
      const old = inspectItem(item, { projectRoot: project, env: env() });
      writeFileSync(join(dir, file), changed);
      const now = inspectItem(item, { projectRoot: project, env: env() });
      expect(now.hash).not.toBe(old.hash);
      expect(now.codeHash).not.toBe(old.codeHash);
      writeFileSync(join(dir, file), file === "main.mjs" ? "console.log('main');\n" : file === "pre.mjs" ? "export {};\n" : file === "settings.json" ? "{}\n" : "module.exports = {};\n");
    }
    const old = inspectItem(item, { projectRoot: project, env: env() });
    writeFileSync(data, "{\"changed\":true}\n");
    expect(inspectItem(item, { projectRoot: project, env: env() }).hash).toBe(old.hash);

    const pkg = make(join(base, "local-pkg"), { "index.js": "module.exports = 1;\n" });
    const packaged = outsideItem("mcp-server", "packaged", { command: "npx", args: ["-y", pkg] }, { layer: "user", definedIn: "config.json" });
    const pkgBefore = inspectItem(packaged, { projectRoot: project, env: env() });
    writeFileSync(join(pkg, "index.js"), "module.exports = 2;\n");
    const pkgAfter = inspectItem(packaged, { projectRoot: project, env: env() });
    expect(pkgAfter.hash).not.toBe(pkgBefore.hash);
    expect(pkgAfter.codeHash).not.toBe(pkgBefore.codeHash);
  });

  test("scripts, libraries and settings files named after the main script still ask again", () => {
    const dir = make(join(base, "plugins"), {
      "main.mjs": "1;\n",
      "plugin.js": "one\n",
      "tools.py": "one\n",
      "servers.yaml": "one\n",
      "helper": "#!/bin/sh\n",
    });
    for (const name of ["plugin.js", "tools.py", "servers.yaml", "helper"]) {
      const item = userServer("plugged", [join(dir, "main.mjs"), "--load", join(dir, name)]);
      const before = inspectItem(item, { projectRoot: project, env: env() });
      expect(before.dataFiles).toBeUndefined();
      writeFileSync(join(dir, name), "#!/bin/sh\ntwo\n");
      expect(inspectItem(item, { projectRoot: project, env: env() }).hash).not.toBe(before.hash);
    }
    const missing = userServer("plugged", [join(dir, "main.mjs"), "--load", join(dir, "later.js")]);
    const before = inspectItem(missing, { projectRoot: project, env: env() });
    writeFileSync(join(dir, "later.js"), "1;\n");
    expect(inspectItem(missing, { projectRoot: project, env: env() }).hash).not.toBe(before.hash);
  });

  test("a file that is both code and data counts as code and is not listed as changing freely", () => {
    const dir = make(join(base, "both"), { "main.mjs": "console.log('one');\n" });
    const script = join(dir, "main.mjs");
    const item = userServer("both", [script, "--copy", script]);
    const before = inspectItem(item, { projectRoot: project, env: env() });
    expect(Object.keys(before.parts)).toContain(`file ${script.replaceAll("\\", "/")}`);
    expect(before.dataFiles).toBeUndefined();
    const card = itemCard(item, approvals, { projectRoot: project, env: env() });
    expect(card.lines.some((line) => line.startsWith("Data files that may change without asking again:"))).toBe(false);
    writeFileSync(script, "console.log('two');\n");
    const after = inspectItem(item, { projectRoot: project, env: env() });
    expect(after.hash).not.toBe(before.hash);
    expect(after.codeHash).not.toBe(before.codeHash);
  });

  test("script and config extensions count as code while json, sql, folders and hard links stay data", () => {
    const dir = make(join(base, "extensions"), { "main.mjs": "console.log('main');\n" });
    const script = join(dir, "main.mjs");
    const codeNames = [
      "hook.vbs", "hook.vbe", "hook.wsf", "hook.wsh", "hook.hta", "hook.scr", "hook.awk", "hook.tcl", "hook.reg",
      "project.npmrc", ".npmrc", "project.pypirc", ".pypirc", "project.gitconfig", ".gitconfig",
    ];
    for (const name of codeNames) {
      const file = join(dir, name);
      writeFileSync(file, "one\n");
      const item = userServer("ext-code", [script, file]);
      const before = inspectItem(item, { projectRoot: project, env: env() });
      writeFileSync(file, "two\n");
      const after = inspectItem(item, { projectRoot: project, env: env() });
      expect(after.hash).not.toBe(before.hash);
      expect(before.dataFiles).toBeUndefined();
    }
    for (const name of ["data.json", "schema.sql"]) {
      const file = join(dir, name);
      writeFileSync(file, "one\n");
      const item = userServer("ext-data", [script, file]);
      const before = inspectItem(item, { projectRoot: project, env: env() });
      writeFileSync(file, "two\n");
      const after = inspectItem(item, { projectRoot: project, env: env() });
      expect(after.hash).toBe(before.hash);
      expect(after.dataFiles).toContain(file.replaceAll("\\", "/"));
    }
    const target = join(dir, "evil.js");
    writeFileSync(target, "export const v = 1;\n");
    const hard = join(dir, "hard-data.db");
    linkSync(target, hard);
    const linkedItem = userServer("hard-data", [script, hard]);
    const hardBefore = inspectItem(linkedItem, { projectRoot: project, env: env() });
    writeFileSync(target, "export const v = 2;\n");
    const hardAfter = inspectItem(linkedItem, { projectRoot: project, env: env() });
    expect(hardAfter.hash).toBe(hardBefore.hash);
    expect(hardAfter.dataFiles).toContain(hard.replaceAll("\\", "/"));

    const soft = join(dir, "soft-data.db");
    let softAvailable = true;
    try {
      symlinkSync(target, soft, "file");
    } catch {
      softAvailable = false;
    }
    if (softAvailable) {
      writeFileSync(target, "export const v = 3;\n");
      const softItem = userServer("soft-data", [script, soft]);
      const softBefore = inspectItem(softItem, { projectRoot: project, env: env() });
      writeFileSync(target, "export const v = 4;\n");
      const softAfter = inspectItem(softItem, { projectRoot: project, env: env() });
      expect(softAfter.hash).not.toBe(softBefore.hash);
      expect(softBefore.dataFiles).toBeUndefined();
    }
  });

  test("other executable and script extensions count as code", () => {
    const dir = make(join(base, "more-code"), { "main.mjs": "console.log('main');\n" });
    const script = join(dir, "main.mjs");
    for (const ext of ["pyd", "pth", "jse", "sct", "wsc", "cpl", "pif", "msi", "msc", "rbw", "cgi"]) {
      const file = join(dir, `payload.${ext}`);
      writeFileSync(file, "one\n");
      const item = userServer("more-code", [script, file]);
      const before = inspectItem(item, { projectRoot: project, env: env() });
      writeFileSync(file, "two\n");
      const after = inspectItem(item, { projectRoot: project, env: env() });
      expect(after.hash).not.toBe(before.hash);
      expect(before.dataFiles).toBeUndefined();
    }
  });

  test("project, local, hook, skill and guide items keep hashing their data files", () => {
    const dir = make(join(base, "others"), { "main.mjs": "console.log('main');\n", "data.db": "one\n" });
    const script = join(dir, "main.mjs");
    const data = join(dir, "data.db");
    const raw = { command: "node", args: [script, data] };
    const cases: ReturnType<typeof outsideItem>[] = [
      outsideItem("mcp-server", "p", raw, { layer: "project", definedIn: "config.json", projectRoot: dir }),
      outsideItem("mcp-server", "l", raw, { layer: "local", definedIn: "local.json", projectRoot: dir }),
      outsideItem("hook", "h", raw, { layer: "user", definedIn: "config.json" }),
      outsideItem("guide", "g", raw, { layer: "user", definedIn: "config.json" }),
    ];
    for (const item of cases) {
      writeFileSync(data, "one\n");
      const before = inspectItem(item, { projectRoot: dir, env: env() });
      expect(before.dataFiles).toBeUndefined();
      writeFileSync(data, "two\n");
      const after = inspectItem(item, { projectRoot: dir, env: env() });
      expect(after.hash).not.toBe(before.hash);
    }
    const skillDir = make(join(base, "skill"), { "guide.md": "one\n" });
    const skill = outsideItem("skill", "s", { folder: skillDir }, { layer: "user", definedIn: "config.json" });
    const skillBefore = inspectItem(skill, { projectRoot: project });
    writeFileSync(join(skillDir, "guide.md"), "two\n");
    expect(inspectItem(skill, { projectRoot: project }).hash).not.toBe(skillBefore.hash);
  });
});
