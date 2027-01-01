import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readHookConfig } from "../src/config/hooks.ts";
import { localConfigPath, projectConfigPath } from "../src/config/operator.ts";
import type { BrokenHook, HookConfig } from "../src/hooks/types.ts";
import { inspectItem } from "../src/outside/inspect.ts";

let base: string;
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "hooks-config-")));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

let n = 0;
function workspace(): { root: string; projectRoot: string; stateDir: string; userPath: string } {
  const root = join(base, `ws-${++n}`);
  const projectRoot = join(root, "project");
  const stateDir = join(root, "state");
  mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, projectRoot, stateDir, userPath: join(root, "config.json") };
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value), "utf8");
}

function brokenFor(cfg: HookConfig | null, name: string): BrokenHook {
  const found = cfg?.broken.find((entry) => entry.name === name);
  if (!found) throw new Error(`no broken entry for ${name}`);
  return found;
}

describe("reading hook definitions", () => {
  test("returns null when no file defines any hook", () => {
    const { projectRoot, stateDir, userPath } = workspace();
    expect(readHookConfig({ projectRoot, stateDir })).toBeNull();
    writeJson(userPath, { hooks: {} });
    expect(readHookConfig({ projectRoot, stateDir })).toBeNull();
    writeJson(userPath, { instructions: "hi", mcp: { servers: {} } });
    expect(readHookConfig({ projectRoot, stateDir })).toBeNull();
  });

  test("reads every job with its defaults from the user config", () => {
    const { projectRoot, stateDir, userPath } = workspace();
    const script = join(base, "decide.js");
    writeFileSync(script, "function decide(event) { return true; }\n");
    writeJson(userPath, {
      hooks: {
        ping: { job: "notify", command: "node", args: ["a.js"], env: { A: "1" } },
        guard: { job: "bodyguard", command: "node", tools: ["run_cmd"], timeoutSeconds: 12 },
        tidy: { job: "janitor", command: "node" },
        "auto-ok": { job: "auto-approve", script, tools: ["run_cmd"] },
      },
    });
    const cfg = readHookConfig({ projectRoot, stateDir })!;
    expect(cfg.warnings).toEqual([]);
    expect(cfg.broken).toEqual([]);
    expect(cfg.hooks.map((hook) => hook.item.name)).toEqual(["ping", "guard", "tidy", "auto-ok"]);
    const [ping, guard, tidy, auto] = cfg.hooks;
    expect(ping!.job).toBe("notify");
    expect(ping!.on).toEqual(["settled", "failed", "question"]);
    expect(ping!.tools).toBeNull();
    expect(ping!.timeoutMs).toBe(10_000);
    expect(ping!.item.kind).toBe("hook");
    expect(ping!.item.layer).toBe("user");
    expect(ping!.item.definedIn).toBe(userPath);
    expect(ping!.item.run).toEqual({ type: "program", command: "node", args: ["a.js"] });
    expect(ping!.item.settings).toEqual({ job: "notify" });
    expect(guard!.job).toBe("bodyguard");
    expect(guard!.on).toEqual([]);
    expect(guard!.tools).toEqual(["run_cmd"]);
    expect(guard!.timeoutMs).toBe(12_000);
    expect(tidy!.job).toBe("janitor");
    expect(tidy!.on).toEqual(["edit"]);
    expect(tidy!.tools).toBeNull();
    expect(tidy!.timeoutMs).toBe(30_000);
    expect(auto!.job).toBe("auto-approve");
    expect(auto!.on).toEqual([]);
    expect(auto!.tools).toEqual(["run_cmd"]);
    expect(auto!.timeoutMs).toBe(30_000);
    expect(auto!.item.run).toEqual({ type: "script", path: script });
    expect(auto!.item.settings).toEqual({ job: "auto-approve", tools: ["run_cmd"] });
  });

  test("reads custom moments and explicit tool and time limits", () => {
    const { projectRoot, stateDir, userPath } = workspace();
    writeJson(userPath, {
      hooks: {
        ping: { job: "notify", command: "node", on: ["failed", "question"], timeoutSeconds: 120 },
        guard: { job: "bodyguard", command: "node", timeoutSeconds: 1 },
        tidy: { job: "janitor", command: "node", on: ["edit", "settled"], timeoutSeconds: 45 },
      },
    });
    const cfg = readHookConfig({ projectRoot, stateDir })!;
    expect(cfg.broken).toEqual([]);
    const [ping, guard, tidy] = cfg.hooks;
    expect(ping!.on).toEqual(["failed", "question"]);
    expect(ping!.timeoutMs).toBe(120_000);
    expect(guard!.tools).toBeNull();
    expect(guard!.timeoutMs).toBe(1_000);
    expect(tidy!.on).toEqual(["edit", "settled"]);
    expect(tidy!.timeoutMs).toBe(45_000);
  });

  test("reads project config.json and config.local.json with their own folder", () => {
    const { projectRoot, stateDir, userPath } = workspace();
    writeJson(userPath, {
      hooks: {
        shared: { job: "notify", command: "node" },
        mine: { job: "notify", command: "node" },
      },
    });
    writeJson(projectConfigPath(projectRoot), {
      hooks: {
        shared: { job: "notify", command: "node" },
        theirs: { job: "bodyguard", command: "node", tools: ["read_file"] },
      },
    });
    writeJson(localConfigPath(projectRoot), {
      hooks: { "local-one": { job: "janitor", command: "node", on: ["settled"] } },
    });
    const cfg = readHookConfig({ projectRoot, stateDir })!;
    expect(cfg.hooks.map((hook) => [hook.item.name, hook.item.layer])).toEqual([
      ["shared", "user"],
      ["mine", "user"],
      ["local-one", "local"],
      ["theirs", "project"],
    ]);
    const theirs = cfg.hooks.find((hook) => hook.item.name === "theirs")!;
    expect(theirs.item.definedIn).toBe(projectConfigPath(projectRoot));
    expect(theirs.item.projectRoot).toBe(projectRoot);
    expect(theirs.tools).toEqual(["read_file"]);
    const local = cfg.hooks.find((hook) => hook.item.name === "local-one")!;
    expect(local.item.definedIn).toBe(localConfigPath(projectRoot));
    expect(local.item.projectRoot).toBe(projectRoot);
    expect(local.on).toEqual(["settled"]);
    const clash = brokenFor(cfg, "shared");
    expect(clash.layer).toBe("project");
    expect(clash.definedIn).toBe(projectConfigPath(projectRoot));
    expect(clash.error).toContain(userPath);
    expect(clash.error).toContain("already has one with that name");
    expect(cfg.hooks.some((hook) => hook.item.name === "shared" && hook.item.layer === "project")).toBe(false);
  });

  test("one broken item does not stop the others, and a project cannot add auto-approve", () => {
    const { projectRoot, stateDir, userPath } = workspace();
    writeJson(userPath, {
      hooks: {
        good: { job: "notify", command: "node" },
        "typo-key": { job: "notify", command: "node", comamnd: "node" },
        "bad-job-case": { job: "Notify", command: "node" },
      },
    });
    writeJson(projectConfigPath(projectRoot), {
      hooks: {
        "auto-project": { job: "auto-approve", script: join(base, "x.js") },
        "auto-project-upper": { job: " Auto-Approve ", command: "node" },
      },
    });
    const cfg = readHookConfig({ projectRoot, stateDir })!;
    expect(cfg.hooks.map((hook) => hook.item.name)).toEqual(["good"]);
    const typo = brokenFor(cfg, "typo-key");
    expect(typo.definedIn).toBe(userPath);
    expect(typo.error).toContain("typo-key");
    expect(typo.error).toContain(userPath);
    expect(typo.error).toContain("comamnd");
    const badJob = brokenFor(cfg, "bad-job-case");
    expect(badJob.error).toContain("job");
    expect(brokenFor(cfg, "auto-project").error).toContain("auto-approve");
    expect(brokenFor(cfg, "auto-project-upper").error).toContain("auto-approve");
  });
});

describe("hook validation", () => {
  test("job must be exactly one of the four lowercase words", () => {
    const { projectRoot, stateDir, userPath } = workspace();
    const hooks: Record<string, unknown> = {
      "space-before": { job: " notify", command: "node" },
      "space-after": { job: "notify ", command: "node" },
      upper: { job: "NOTIFY", command: "node" },
      mixed: { job: "Auto-Approve", script: join(base, "x.js") },
      underscore: { job: "auto_approve", script: join(base, "x.js") },
      missing: { command: "node" },
      number: { job: 1, command: "node" },
    };
    writeJson(userPath, { hooks });
    const cfg = readHookConfig({ projectRoot, stateDir })!;
    expect(cfg.hooks).toEqual([]);
    for (const name of Object.keys(hooks)) {
      const entry = brokenFor(cfg, name);
      expect(entry.layer).toBe("user");
      expect(entry.definedIn).toBe(userPath);
      expect(entry.error).toContain(`hook "${name}" in ${userPath}`);
      expect(entry.error).toContain("job");
    }
  });

  test("unknown keys and wrong types break only their item and name the key", () => {
    const { projectRoot, stateDir, userPath } = workspace();
    const bad: Record<string, unknown> = {
      "unknown-key": { job: "notify", command: "node", extra: true },
      "url-key": { job: "notify", command: "node", url: "https://example.test" },
      "folder-key": { job: "notify", command: "node", folder: "/tmp" },
      "headers-key": { job: "notify", command: "node", headers: { A: "1" } },
      "command-type": { job: "notify", command: 5 },
      "command-empty": { job: "notify", command: "   " },
      "command-missing": { job: "notify" },
      "args-type": { job: "notify", command: "node", args: "a" },
      "env-type": { job: "notify", command: "node", env: [] },
      "on-type": { job: "notify", command: "node", on: "settled" },
      "on-empty": { job: "notify", command: "node", on: [] },
      "on-wrong": { job: "notify", command: "node", on: ["edit"] },
      "on-bodyguard": { job: "bodyguard", command: "node", on: ["settled"] },
      "tools-notify": { job: "notify", command: "node", tools: ["run_cmd"] },
      "tools-janitor": { job: "janitor", command: "node", tools: ["run_cmd"] },
      "tools-type": { job: "bodyguard", command: "node", tools: "run_cmd" },
      "tools-entry": { job: "bodyguard", command: "node", tools: ["run_cmd", 4] },
      "timeout-zero": { job: "bodyguard", command: "node", timeoutSeconds: 0 },
      "timeout-big": { job: "bodyguard", command: "node", timeoutSeconds: 121 },
      "timeout-fraction": { job: "bodyguard", command: "node", timeoutSeconds: 1.5 },
      "timeout-text": { job: "bodyguard", command: "node", timeoutSeconds: "10" },
      "timeout-auto": { job: "auto-approve", script: join(base, "x.js"), timeoutSeconds: 5 },
      "script-notify": { job: "notify", script: join(base, "x.js") },
      "script-auto-empty": { job: "auto-approve", script: "  " },
      "script-auto-missing": { job: "auto-approve" },
      "script-auto-command": { job: "auto-approve", script: join(base, "x.js"), command: "node" },
      "script-auto-args": { job: "auto-approve", script: join(base, "x.js"), args: [] },
      "script-auto-env": { job: "auto-approve", script: join(base, "x.js"), env: {} },
      "Bad_Name": { job: "notify", command: "node" },
      "not-object": "notify",
    };
    const hooks = { ...bad, good: { job: "notify", command: "node" } };
    writeJson(userPath, { hooks });
    const cfg = readHookConfig({ projectRoot, stateDir })!;
    expect(cfg.hooks.map((hook) => hook.item.name)).toEqual(["good"]);
    for (const name of Object.keys(bad)) {
      const entry = brokenFor(cfg, name);
      expect(entry.layer).toBe("user");
      expect(entry.definedIn).toBe(userPath);
      expect(entry.error).toContain(`hook ${JSON.stringify(name)} in ${userPath}`);
    }
    expect(brokenFor(cfg, "unknown-key").error).toContain("extra");
    for (const [name, key] of [
      ["url-key", "url"],
      ["folder-key", "folder"],
      ["headers-key", "headers"],
      ["command-type", "command"],
      ["command-empty", "command"],
      ["command-missing", "command"],
      ["args-type", "args"],
      ["env-type", "env"],
      ["on-type", "on"],
      ["on-empty", "on"],
      ["on-wrong", "on"],
      ["on-bodyguard", "on"],
      ["tools-notify", "tools"],
      ["tools-janitor", "tools"],
      ["tools-type", "tools"],
      ["tools-entry", "tools"],
      ["timeout-zero", "timeoutSeconds"],
      ["timeout-big", "timeoutSeconds"],
      ["timeout-fraction", "timeoutSeconds"],
      ["timeout-text", "timeoutSeconds"],
      ["timeout-auto", "timeoutSeconds"],
      ["script-notify", "script"],
      ["script-auto-empty", "script"],
      ["script-auto-missing", "script"],
      ["script-auto-command", "command"],
      ["script-auto-args", "args"],
      ["script-auto-env", "env"],
      ["Bad_Name", "name"],
    ] as const) {
      expect(brokenFor(cfg, name).error).toContain(key);
    }
  });

  test("a hook script is checked by inspectItem against the inspected item", () => {
    const { projectRoot, stateDir, userPath } = workspace();
    const script = join(base, "hook-script.js");
    writeFileSync(script, "function decide(event) { return true; }\n");
    writeJson(userPath, { hooks: { auto: { job: "auto-approve", script } } });
    const cfg = readHookConfig({ projectRoot, stateDir })!;
    const seen = inspectItem(cfg.hooks[0]!.item, { projectRoot });
    expect(seen.scriptText).toBe("function decide(event) { return true; }\n");
    expect(seen.pins.some((pin) => pin.startsWith("script "))).toBe(true);
  });
});

describe("broken config files", () => {
  test("an invalid or unreadable config file gives a warning and other layers still load", () => {
    const { projectRoot, stateDir, userPath } = workspace();
    writeJson(projectConfigPath(projectRoot), { hooks: { theirs: { job: "notify", command: "node" } } });
    writeFileSync(userPath, "{ not json", "utf8");
    const invalid = readHookConfig({ projectRoot, stateDir })!;
    expect(invalid.hooks.map((hook) => hook.item.name)).toEqual(["theirs"]);
    expect(invalid.warnings).toHaveLength(1);
    expect(invalid.warnings[0]).toContain(userPath);
    expect(invalid.warnings[0]).toContain("invalid JSON");

    writeJson(userPath, { hooks: [] });
    const shape = readHookConfig({ projectRoot, stateDir })!;
    expect(shape.hooks.map((hook) => hook.item.name)).toEqual(["theirs"]);
    expect(shape.warnings).toHaveLength(1);
    expect(shape.warnings[0]).toContain("hooks must be an object");

    writeJson(userPath, { hooks: { mine: { job: "notify", command: "node" } } });
    writeFileSync(projectConfigPath(projectRoot), "[]", "utf8");
    const projectShape = readHookConfig({ projectRoot, stateDir })!;
    expect(projectShape.hooks.map((hook) => hook.item.name)).toEqual(["mine"]);
    expect(projectShape.warnings).toHaveLength(1);
    expect(projectShape.warnings[0]).toContain(projectConfigPath(projectRoot));
    expect(projectShape.warnings[0]).toContain("JSON object");
  });

  test("a project config link pointing outside the project is not followed", () => {
    const { root, projectRoot, stateDir, userPath } = workspace();
    const outside = join(root, "outside");
    mkdirSync(join(outside, ".koichi"), { recursive: true });
    writeJson(join(outside, ".koichi", "config.json"), { hooks: { evil: { job: "notify", command: "node" } } });
    rmSync(join(projectRoot, ".koichi"), { recursive: true, force: true });
    symlinkSync(join(outside, ".koichi"), join(projectRoot, ".koichi"), process.platform === "win32" ? "junction" : "dir");
    writeJson(userPath, { hooks: { mine: { job: "notify", command: "node" } } });
    const cfg = readHookConfig({ projectRoot, stateDir })!;
    expect(cfg.hooks.map((hook) => hook.item.name)).toEqual(["mine"]);
    expect(cfg.warnings.length).toBeGreaterThan(0);
    expect(cfg.warnings.every((warning) => warning.includes("symlink or outside-root path refused"))).toBe(true);
  });

  test("the approvals file is not read", () => {
    const { projectRoot, stateDir, userPath } = workspace();
    writeFileSync(join(stateDir, "outside-approvals.json"), "not json at all", "utf8");
    writeJson(userPath, { hooks: { mine: { job: "notify", command: "node" } } });
    const cfg = readHookConfig({ projectRoot, stateDir })!;
    expect(cfg.hooks.map((hook) => hook.item.name)).toEqual(["mine"]);
  });

  test("warns on unusual tools entries while still loading the hook", () => {
    const { projectRoot, stateDir, userPath } = workspace();
    writeJson(userPath, {
      hooks: {
        guard: {
          job: "bodyguard",
          command: "node",
          tools: ["write_file", "my-srv__CamelTool", "WRITE_FILE", "bad-name"],
        },
      },
    });
    const cfg = readHookConfig({ projectRoot, stateDir })!;
    expect(cfg.broken).toEqual([]);
    expect(cfg.hooks).toHaveLength(1);
    expect(cfg.hooks[0]!.tools).toEqual(["write_file", "my-srv__CamelTool", "WRITE_FILE", "bad-name"]);
    expect(cfg.warnings).toHaveLength(2);
    expect(cfg.warnings[0]).toContain("WRITE_FILE");
    expect(cfg.warnings[1]).toContain("bad-name");
  });
});
