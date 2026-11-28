import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, type CheckOptions } from "../src/gateway/chain.ts";
import { effectivePermMode } from "../src/gateway/permissions/apply.ts";
import { mergePermissions } from "../src/gateway/permissions/config.ts";
import { DEFAULT_TABLE } from "../src/gateway/permissions/table.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

const registry = defaultRegistry();

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-smartgate-")));
  dirs.push(base);
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "a.txt"), "a");
  return { root, stateDir: join(base, "state") };
}

function optsFor(root: string, stateDir: string, over?: Partial<CheckOptions>): CheckOptions {
  return { mode: "build", projectRoot: root, stateDir, registry, ...over };
}

describe("smart gate", () => {
  test("smart flag reads the smart row", () => {
    expect(effectivePermMode("build", false, true)).toBe("smart");
    expect(effectivePermMode("build", false)).toBe("build");
    expect(effectivePermMode("build", true, true)).toBe("auto");
  });

  test("a network call asks as review in smart mode and as ask in build mode", () => {
    const { root, stateDir } = setup();
    const args = { command: "curl https://example.invalid" };
    const smart = check("run_cmd", args, optsFor(root, stateDir, { smart: true }));
    expect(smart.verdict).toBe("ask");
    expect(smart.permission).toEqual({ mode: "smart", category: "network", value: "review", source: "default" });
    const build = check("run_cmd", args, optsFor(root, stateDir));
    expect(build.verdict).toBe("ask");
    expect(build.permission).toBeUndefined();
  });

  test("smart build-allow cells still allow", () => {
    const { root, stateDir } = setup();
    const v = check("write_file", { path: "new.txt", content: "x" }, optsFor(root, stateDir, { smart: true }));
    expect(v.verdict).toBe("allow");
  });

  test("a global smart.network=deny denies in smart mode only", () => {
    const { root, stateDir } = setup();
    const merged = mergePermissions(DEFAULT_TABLE, { smart: { network: "deny" } }, undefined);
    const args = { command: "curl https://example.invalid" };
    const denied = check("run_cmd", args, optsFor(root, stateDir, { smart: true, permissions: merged }));
    expect(denied.verdict).toBe("deny");
    expect(denied.permission).toEqual({ mode: "smart", category: "network", value: "deny", source: "global" });
    const build = check("run_cmd", args, optsFor(root, stateDir, { permissions: merged }));
    expect(build.verdict).toBe("ask");
  });
});
