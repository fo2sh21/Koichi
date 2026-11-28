import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeConfigs, readConfigFile } from "../../src/config/operator.ts";
import { APP_DIR } from "../../src/core/app-name.ts";
import {
  approvePolicy,
  loadProjectPolicy,
  readPolicyFile,
} from "../../src/gateway/policy.ts";
import { defaultRegistry } from "../../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function freshDir(name: string): string {
  const dir = join(tmpdir(), `lma-perm-${process.pid}-${name}-${Date.now()}`);
  dirs.push(dir);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("operator permissions loader", () => {
  test("a global config accepts and returns parsed permissions", () => {
    const dir = freshDir("operator-ok");
    const path = join(dir, "config.json");
    writeFileSync(
      path,
      JSON.stringify({ permissions: { build: { network: "allow", cmd: false }, smart: { network: "review" } } }),
    );
    const got = readConfigFile(path);
    expect(got?.config.permissions).toEqual({
      build: { network: "allow", cmd: "deny" },
      smart: { network: "review" },
    });
  });

  test("a bad permissions value errors naming the operator config", () => {
    const dir = freshDir("operator-bad");
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ permissions: { build: { network: "maybe" } } }));
    expect(() => readConfigFile(path)).toThrow("invalid permissions value");
  });

  test("a config without permissions has no permissions key", () => {
    const dir = freshDir("operator-missing");
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ provider: "x" }));
    expect(readConfigFile(path)?.config.permissions).toBeUndefined();
  });

  test("mergeConfigs merges permissions per key with later layers winning", () => {
    const merged = mergeConfigs(
      { permissions: { build: { network: "allow", cmd: "allow" } } },
      { permissions: { build: { network: "deny" } } },
    );
    expect(merged.permissions).toEqual({ build: { network: "deny", cmd: "allow" } });
  });
});

describe("project policy permissions loader", () => {
  function setup(name: string) {
    const base = freshDir(name);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(join(root, APP_DIR), { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    return { root, stateDir };
  }

  function writePolicy(root: string, value: unknown): void {
    writeFileSync(join(root, APP_DIR, "policy.json"), JSON.stringify(value));
  }

  const WITH_PERMISSIONS = {
    version: 1,
    grants: [{ tool: "write_file", grantKey: "write_file" }],
    permissions: { build: { network: "allow" } },
  };

  test("a policy file accepts and returns parsed permissions", () => {
    const { root } = setup("policy-ok");
    writePolicy(root, WITH_PERMISSIONS);
    const read = readPolicyFile(root);
    expect(read.status).toBe("ok");
    if (read.status !== "ok") return;
    expect(read.permissions).toEqual({ build: { network: "allow" } });
  });

  test("a policy without permissions returns no permissions", () => {
    const { root } = setup("policy-plain");
    writePolicy(root, { version: 1, grants: [] });
    const read = readPolicyFile(root);
    expect(read.status).toBe("ok");
    if (read.status !== "ok") return;
    expect(read.permissions).toBeUndefined();
  });

  test("bad permissions in a policy file are invalid", () => {
    const { root } = setup("policy-bad");
    writePolicy(root, { version: 1, grants: [], permissions: { build: { network: "maybe" } } });
    const read = readPolicyFile(root);
    expect(read.status).toBe("invalid");
  });

  test("an unapproved project policy returns nothing", () => {
    const { root, stateDir } = setup("policy-unapproved");
    writePolicy(root, WITH_PERMISSIONS);
    const loaded = loadProjectPolicy(stateDir, root, defaultRegistry().version);
    expect(loaded.status).toBe("ignored");
  });

  test("an approved project policy returns permissions until it changes", () => {
    const { root, stateDir } = setup("policy-approved");
    writePolicy(root, WITH_PERMISSIONS);
    const version = defaultRegistry().version;
    const approved = approvePolicy(stateDir, root, version);
    expect(approved.permissions).toEqual({ build: { network: "allow" } });
    const loaded = loadProjectPolicy(stateDir, root, version);
    expect(loaded.status).toBe("approved");
    if (loaded.status !== "approved") return;
    expect(loaded.grants).toEqual(WITH_PERMISSIONS.grants);
    expect(loaded.permissions).toEqual({ build: { network: "allow" } });
    writePolicy(root, {
      ...WITH_PERMISSIONS,
      permissions: { build: { network: "deny" } },
    });
    expect(loadProjectPolicy(stateDir, root, version).status).toBe("ignored");
  });
});
