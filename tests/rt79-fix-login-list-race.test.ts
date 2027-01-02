import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import type { CheckedFetch, KeychainStore } from "../src/mcp/link.ts";
import { loginIdentityKey, loginState } from "../src/mcp/login/index.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { keyEntryName, loginServerKeyHash } from "../src/mcp/login/identity.ts";
import { withAsyncStateLock } from "../src/mcp/login/lock.ts";
import { runMcpCommand } from "../src/runtime/mcp-command.ts";
import { loadMcpConfigForProject } from "../src/runtime/mcp-home.ts";
import { MemoryKeychain } from "./mcp-http-fixture.ts";
import { PUBLIC_MCP_URL, drivePublicLoginCallback, startPublicLoginEnv } from "./mcp-login-public-fixture.ts";

setDefaultTimeout(20_000);

const dirs: string[] = [];
const savedUserConfig = process.env[USER_CONFIG_ENV];

afterEach(() => {
  if (savedUserConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = savedUserConfig;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeConfig(userConfig: string, url: string): void {
  writeFileSync(userConfig, JSON.stringify({ mcp: { servers: { api: { url } } } }), "utf8");
  process.env[USER_CONFIG_ENV] = userConfig;
}

function setup(): { stateDir: string; projectRoot: string; userConfig: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rt79-fix-list-race-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const userConfig = join(base, "config.json");
  writeConfig(userConfig, PUBLIC_MCP_URL);
  return { stateDir, projectRoot, userConfig };
}

function approveAt(env: ReturnType<typeof setup>, url: string): void {
  writeConfig(env.userConfig, url);
  const entry = loadMcpConfigForProject(env.stateDir, env.projectRoot, { userPath: env.userConfig }).servers[0]!;
  new OutsideApprovals(env.stateDir).approve(entry.item, inspectItem(entry.item, { projectRoot: env.projectRoot }), {
    clientId: "tester",
    name: "Tester",
    kind: "human",
    scopes: ["admin"],
  });
}

function launchLogin(
  env: ReturnType<typeof setup>,
  url: string,
  keychain: KeychainStore,
  fetch: CheckedFetch,
): Promise<{ exitCode: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  writeConfig(env.userConfig, url);
  const running = runMcpCommand(["login", "api"], {
    stateDir: env.stateDir,
    projectRoot: env.projectRoot,
    io: {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      interactive: true,
      confirm: async () => true,
    },
    keychain,
    fetchFor: () => fetch,
    openBrowser: async (page) => {
      await drivePublicLoginCallback(page);
    },
  });
  return running.then((r) => ({ exitCode: r.exitCode, out: out.join(""), err: err.join("") }));
}

function launchLogout(
  env: ReturnType<typeof setup>,
  url: string,
  keychain: KeychainStore,
  fetch: CheckedFetch,
): Promise<{ exitCode: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  writeConfig(env.userConfig, url);
  const running = runMcpCommand(["logout", "api"], {
    stateDir: env.stateDir,
    projectRoot: env.projectRoot,
    io: {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      interactive: false,
      confirm: async () => false,
    },
    keychain,
    fetchFor: () => fetch,
  });
  return running.then((r) => ({ exitCode: r.exitCode, out: out.join(""), err: err.join("") }));
}

describe("fix: the saved-login list keeps every login", () => {
  test("two concurrent logins at different addresses keep both entries", async () => {
    const env = setup();
    const url1 = PUBLIC_MCP_URL;
    const url2 = `${PUBLIC_MCP_URL}?v=2`;
    approveAt(env, url1);
    approveAt(env, url2);
    const fake = startPublicLoginEnv();
    const k1 = loginIdentityKey({ server: "api", address: url1, layer: "user" });
    const k2 = loginIdentityKey({ server: "api", address: url2, layer: "user" });
    const base = new MemoryKeychain();
    const releases: Array<() => void> = [];
    let bothReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      bothReady = resolve;
    });
    let holding = true;
    const keychain: KeychainStore = {
      get: (name) => base.get(name),
      delete: (name) => base.delete(name),
      set: async (name, value) => {
        if (holding && name.startsWith("mcp:s:") && (value.includes(k1) || value.includes(k2))) {
          await new Promise<void>((resolve) => {
            releases.push(resolve);
            if (releases.length === 2) bothReady();
          });
        }
        return base.set(name, value);
      },
    };
    const p1 = launchLogin(env, url1, keychain, fake.fetch);
    const p2 = launchLogin(env, url2, keychain, fake.fetch);
    await Promise.race([ready, new Promise((resolve) => setTimeout(resolve, 400))]);
    holding = false;
    for (const release of releases.splice(0)) release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect([r1.exitCode, r2.exitCode]).toEqual([0, 0]);
    const afterLogout = await launchLogout(env, url1, base, fake.fetch);
    expect(afterLogout.exitCode).toBe(0);
    expect(await loginState({ identity: { server: "api", address: url2, layer: "user" }, keychain: base })).toBe("none");
    expect(base.data.size).toBe(0);
  });

  test("a login at another address during logout is removed as well", async () => {
    const env = setup();
    const url1 = PUBLIC_MCP_URL;
    const url2 = `${PUBLIC_MCP_URL}?v=2`;
    approveAt(env, url1);
    approveAt(env, url2);
    const fake = startPublicLoginEnv();
    const base = new MemoryKeychain();
    const first = await launchLogin(env, url1, base, fake.fetch);
    expect(first.exitCode).toBe(0);

    let revokeStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      revokeStarted = resolve;
    });
    let releaseRevoke!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRevoke = resolve;
    });
    const gatedFetch: CheckedFetch = async (input, init) => {
      const u = new URL(String(input));
      if (u.pathname === "/revoke") {
        revokeStarted();
        await gate;
      }
      return fake.fetch(input, init);
    };
    const logout1 = launchLogout(env, url1, base, gatedFetch);
    await started;
    const secondLogin = await launchLogin(env, url2, base, fake.fetch);
    expect(secondLogin.exitCode).toBe(0);
    writeConfig(env.userConfig, url1);
    releaseRevoke();
    const logout1Result = await logout1;
    expect(logout1Result.exitCode).toBe(0);
    const logout2 = await launchLogout(env, url1, base, fake.fetch);
    expect(logout2.out).toContain("had no login");
    expect(
      await loginState({ identity: { server: "api", address: url2, layer: "user" }, keychain: base }),
    ).toBe("none");
    expect(base.data.size).toBe(0);
  });

  test("a working login still reads when the list or its lock cannot be written", async () => {
    const env = setup();
    const url = PUBLIC_MCP_URL;
    approveAt(env, url);
    const fake = startPublicLoginEnv();
    const base = new MemoryKeychain();
    expect((await launchLogin(env, url, base, fake.fetch)).exitCode).toBe(0);
    const identity = { server: "api", address: url, layer: "user" } as const;

    const noList = new MemoryKeychain();
    for (const [name, value] of base.data) if (!name.startsWith("mcp:s:")) noList.data.set(name, value);
    const refusingStore: KeychainStore = {
      get: (name) => noList.get(name),
      delete: (name) => noList.delete(name),
      set: async (name, value) => {
        if (name.startsWith("mcp:s:")) throw new Error("list write refused");
        return noList.set(name, value);
      },
    };
    expect(await loginState({ identity, keychain: refusingStore, stateDir: env.stateDir })).toBe("in");

    const blockedDir = join(env.stateDir, "..", "blocked-dir");
    writeFileSync(blockedDir, "not a directory", "utf8");
    expect(await loginState({ identity, keychain: base, stateDir: blockedDir })).toBe("in");
  });

  test("reading a listed login does not wait for the list lock", async () => {
    const env = setup();
    approveAt(env, PUBLIC_MCP_URL);
    const base = new MemoryKeychain();
    expect((await launchLogin(env, PUBLIC_MCP_URL, base, startPublicLoginEnv().fetch)).exitCode).toBe(0);
    const identity = { server: "api", address: PUBLIC_MCP_URL, layer: "user" } as const;
    const lockFile = `mcp-login-${loginServerKeyHash(identity).slice(0, 16)}.lock`;
    const seen = await withAsyncStateLock(env.stateDir, lockFile, "busy", () =>
      Promise.race([
        loginState({ identity, keychain: base, stateDir: env.stateDir }),
        new Promise((resolve) => setTimeout(() => resolve("waited"), 2_000)),
      ]),
    );
    expect(seen).toBe("in");
  });

  test("a saved login that cannot be read does not stop the others from being removed", async () => {
    const env = setup();
    const url2 = `${PUBLIC_MCP_URL}?v=2`;
    approveAt(env, PUBLIC_MCP_URL);
    approveAt(env, url2);
    const fake = startPublicLoginEnv();
    const base = new MemoryKeychain();
    expect((await launchLogin(env, PUBLIC_MCP_URL, base, fake.fetch)).exitCode).toBe(0);
    expect((await launchLogin(env, url2, base, fake.fetch)).exitCode).toBe(0);
    const broken = keyEntryName(loginIdentityKey({ server: "api", address: PUBLIC_MCP_URL, layer: "user" }));
    const keychain: KeychainStore = {
      get: async (name) => {
        if (name === broken) throw new Error("entry unreadable");
        return base.get(name);
      },
      set: (name, value) => base.set(name, value),
      delete: (name) => base.delete(name),
    };
    expect((await launchLogout(env, PUBLIC_MCP_URL, keychain, fake.fetch)).exitCode).not.toBe(0);
    expect(await loginState({ identity: { server: "api", address: url2, layer: "user" }, keychain: base })).toBe("none");
    expect((await launchLogout(env, PUBLIC_MCP_URL, base, fake.fetch)).out).toContain("had a login; it was removed");
    expect(base.data.size).toBe(0);
  });
});
