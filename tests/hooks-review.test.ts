import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readHookConfig } from "../src/config/hooks.ts";
import { localConfigPath, projectConfigPath, readConfigFile } from "../src/config/operator.ts";
import type { BrokenHook, HookConfig } from "../src/hooks/types.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { itemCard } from "../src/outside/card.ts";
import { outsideItem } from "../src/outside/item.ts";

let base: string;
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "hooks-review-")));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

let n = 0;
function workspace() {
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

function brokenFor(cfg: HookConfig | null, name: string, layer: string): BrokenHook {
  const found = cfg?.broken.find((entry) => entry.name === name && entry.layer === layer);
  if (!found) throw new Error(`no broken entry for ${name} in ${layer}`);
  return found;
}

describe("readHookConfig review fixes", () => {
  test("a warning with no hooks still returns the warnings", () => {
    const { projectRoot, stateDir, userPath } = workspace();
    writeJson(userPath, { hooks: [] });
    const cfg = readHookConfig({ projectRoot, stateDir });
    expect(cfg).not.toBeNull();
    expect(cfg!.hooks).toEqual([]);
    expect(cfg!.broken).toEqual([]);
    expect(cfg!.warnings).toHaveLength(1);
    expect(cfg!.warnings[0]).toContain("hooks must be an object");

    writeFileSync(userPath, "{ not json", "utf8");
    const invalid = readHookConfig({ projectRoot, stateDir });
    expect(invalid).not.toBeNull();
    expect(invalid!.warnings).toHaveLength(1);
    expect(invalid!.warnings[0]).toContain("invalid JSON");
  });

  test("a broken entry keeps its name taken in every layer pair", () => {
    const pairs = [
      ["user", "local"],
      ["user", "project"],
      ["local", "project"],
    ] as const;
    for (const [higher, lower] of pairs) {
      const { projectRoot, stateDir, userPath } = workspace();
      const paths = {
        user: userPath,
        local: localConfigPath(projectRoot),
        project: projectConfigPath(projectRoot),
      };
      writeJson(paths[higher], { hooks: { guard: { job: "notify", command: "node", extra: true } } });
      writeJson(paths[lower], { hooks: { guard: { job: "notify", command: "node" }, other: { job: "notify", command: "node" } } });
      const cfg = readHookConfig({ projectRoot, stateDir })!;
      expect(cfg.hooks.map((hook) => hook.item.name)).toEqual(["other"]);
      const higherBroken = brokenFor(cfg, "guard", higher);
      expect(higherBroken.definedIn).toBe(paths[higher]);
      expect(higherBroken.error).toContain("extra");
      const lowerBroken = brokenFor(cfg, "guard", lower);
      expect(lowerBroken.definedIn).toBe(paths[lower]);
      expect(lowerBroken.error).toContain(paths[higher]);
      expect(lowerBroken.error).toContain("already has one with that name");
    }
  });

  test("unsafe names on Object.prototype and UNSAFE_KEYS are refused", () => {
    const { projectRoot, stateDir, userPath } = workspace();
    writeJson(userPath, {
      hooks: {
        constructor: { job: "notify", command: "node" },
        prototype: { job: "notify", command: "node" },
        ["__proto__"]: { job: "notify", command: "node" },
        good: { job: "notify", command: "node" },
      },
    });
    const cfg = readHookConfig({ projectRoot, stateDir })!;
    expect(cfg.hooks.map((hook) => hook.item.name)).toEqual(["good"]);
    for (const name of ["constructor", "prototype", "__proto__"]) {
      const entry = brokenFor(cfg, name, "user");
      expect(entry.error).toContain("the name may hold only");
    }
  });

  test("a config with hooks does not warn about an unknown hooks key", () => {
    const { root } = workspace();
    const path = join(root, "operator.json");
    writeJson(path, { hooks: { ping: { job: "notify", command: "node" } }, instructions: "hi" });
    const file = readConfigFile(path)!;
    expect(file.warnings).toEqual([]);
  });
});

describe("a hook script card with more lines than shown", () => {
  test("adds the line count and path, and omits it when the whole script is shown", () => {
    const { root, projectRoot } = workspace();
    const approvals = new OutsideApprovals(join(root, "state"));
    const long = join(root, "long.js");
    writeFileSync(long, "one();\ntwo();\nthree();\nfour();\nfive();\n");
    const item = outsideItem("hook", "auto", { job: "auto-approve", script: long }, { layer: "user", definedIn: "user.json" });
    const lines = itemCard(item, approvals, { projectRoot }).lines;
    expect(lines).toContain(`Script has 5 lines; read it all in ${long}`);

    const short = join(root, "short.js");
    writeFileSync(short, "one();\ntwo();\nthree();\n");
    const small = outsideItem("hook", "short", { job: "auto-approve", script: short }, { layer: "user", definedIn: "user.json" });
    const shortLines = itemCard(small, approvals, { projectRoot }).lines;
    expect(shortLines.some((line) => line.startsWith("Script has "))).toBe(false);
  });
});
