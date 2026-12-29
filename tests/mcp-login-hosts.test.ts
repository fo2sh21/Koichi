import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMcpServers } from "../src/config/mcp.ts";
import { McpNeedsLogin, type KeychainStore } from "../src/mcp/link.ts";
import {
  createQuietLogin,
  issuerEntryName,
  issuerKeyHash,
  loginIdentityKey,
  loginToServer,
  logoutOfServer,
  readEntry,
  writeEntry,
  type LoginIdentity,
  type LoginIssuerRecord,
} from "../src/mcp/login/index.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { runMcpCommand, type McpCommandIO } from "../src/runtime/mcp-command.ts";
import { MemoryKeychain } from "./mcp-http-fixture.ts";
import {
  PUBLIC_API_ORIGIN,
  PUBLIC_LOGIN_ORIGIN,
  PUBLIC_MCP_URL,
  PUBLIC_OTHER_ORIGIN,
  catchLoginError,
  drivePublicLoginCallback,
  startPublicLoginEnv,
  type PublicLoginEnv,
  type PublicRequest,
} from "./mcp-login-public-fixture.ts";

setDefaultTimeout(20_000);

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const identity: LoginIdentity = { server: "api", address: PUBLIC_MCP_URL, layer: "user" };

function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "koichi-login-hosts-"));
  dirs.push(dir);
  return dir;
}

function issuerEntry(): string {
  return issuerEntryName(loginIdentityKey(identity), issuerKeyHash(PUBLIC_API_ORIGIN));
}

async function readIssuerRecord(keychain: KeychainStore): Promise<LoginIssuerRecord | undefined> {
  return readEntry<LoginIssuerRecord>(keychain, issuerEntry());
}

async function login(env: PublicLoginEnv, keychain: KeychainStore, stateDir: string): Promise<void> {
  await loginToServer({
    identity,
    fetch: env.fetch,
    keychain,
    stateDir,
    confirm: async () => true,
    open: (url) => drivePublicLoginCallback(url),
  });
}

const tokenPosts = (env: PublicLoginEnv, host: string): PublicRequest[] =>
  env.requests.filter((r) => r.method === "POST" && r.url === `${host}/token`);

describe("login across several hosts", () => {
  test("shows both hosts, stores the origin list, and logs out to the listed second host", async () => {
    const env = startPublicLoginEnv();
    const stateDir = makeStateDir();
    const keychain = new MemoryKeychain();
    const seen: Array<{ host: string; address: string; hosts: readonly string[] }> = [];
    await loginToServer({
      identity,
      fetch: env.fetch,
      keychain,
      stateDir,
      confirm: async (host, address, hosts) => {
        seen.push({ host, address, hosts });
        return true;
      },
      open: (url) => drivePublicLoginCallback(url),
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.host).toBe("login.example.com");
    expect(seen[0]!.hosts).toEqual(["api.example.com", "login.example.com"]);
    const record = await readIssuerRecord(keychain);
    expect(record?.origins).toEqual([PUBLIC_API_ORIGIN, PUBLIC_LOGIN_ORIGIN]);
    expect(record?.revocationEndpoint).toBe(`${PUBLIC_LOGIN_ORIGIN}/revoke`);

    await logoutOfServer({ identity, fetch: env.fetch, keychain, stateDir });
    const revokes = env.requests.filter((r) => r.method === "POST" && r.url === `${PUBLIC_LOGIN_ORIGIN}/revoke`);
    expect(revokes).toHaveLength(2);
    expect(keychain.data.size).toBe(0);
  });

  test("renews to a listed second host and keeps the stored list through changed endpoints", async () => {
    const env = startPublicLoginEnv();
    const stateDir = makeStateDir();
    const keychain = new MemoryKeychain();
    await login(env, keychain, stateDir);
    env.state.tokenHost = "login";
    env.state.loginPageHost = "other";
    env.state.registrationHost = "other";
    const quiet = createQuietLogin({ identity, fetch: env.fetch, keychain, stateDir });
    expect(await quiet.access()).toBe(env.accessValues[0]);
    await quiet.renew();
    expect(await quiet.access()).toBe(env.accessValues[1]);
    expect(tokenPosts(env, PUBLIC_LOGIN_ORIGIN)).toHaveLength(1);
    expect(env.requests.some((r) => r.url.startsWith(PUBLIC_OTHER_ORIGIN))).toBe(false);
    expect((await readIssuerRecord(keychain))?.origins).toEqual([PUBLIC_API_ORIGIN, PUBLIC_LOGIN_ORIGIN]);
  });

  test("renewal to an unlisted token host sends nothing and asks for login", async () => {
    const env = startPublicLoginEnv();
    const stateDir = makeStateDir();
    const keychain = new MemoryKeychain();
    await login(env, keychain, stateDir);
    env.state.tokenHost = "other";
    const before = env.requests.length;
    const quiet = createQuietLogin({ identity, fetch: env.fetch, keychain, stateDir });
    const err = await catchLoginError(quiet.renew());
    expect(err).toBeInstanceOf(McpNeedsLogin);
    expect(err?.message).toContain("other.example.com");
    expect(err?.message).toContain('koichi mcp login api');
    expect(env.requests.slice(before).some((r) => r.url.startsWith(PUBLIC_OTHER_ORIGIN))).toBe(false);
    expect(tokenPosts(env, PUBLIC_OTHER_ORIGIN)).toHaveLength(0);
    expect(tokenPosts(env, PUBLIC_API_ORIGIN).filter((r) => r.body.includes("refresh_token"))).toHaveLength(0);
  });

  test("old or malformed origin lists allow only the issuer origin", async () => {
    const env = startPublicLoginEnv();
    const stateDir = makeStateDir();
    const keychain = new MemoryKeychain();
    await login(env, keychain, stateDir);
    const record = (await readIssuerRecord(keychain))!;
    const { origins: _dropped, ...withoutOrigins } = record;
    await writeEntry(keychain, issuerEntry(), withoutOrigins);

    const quietOld = createQuietLogin({ identity, fetch: env.fetch, keychain, stateDir });
    await quietOld.renew();
    expect((await readIssuerRecord(keychain))?.origins).toBeUndefined();
    expect(await quietOld.access()).toBe(env.accessValues[1]);

    env.state.tokenHost = "login";
    const oldSecondHost = await catchLoginError(
      createQuietLogin({ identity, fetch: env.fetch, keychain, stateDir }).renew(),
    );
    expect(oldSecondHost).toBeInstanceOf(McpNeedsLogin);
    expect(oldSecondHost?.message).toContain("login.example.com");

    const stored = (await readIssuerRecord(keychain))!;
    await writeEntry(keychain, issuerEntry(), {
      ...stored,
      origins: [PUBLIC_API_ORIGIN, "not-an-origin"],
    });
    const malformedSecondHost = await catchLoginError(
      createQuietLogin({ identity, fetch: env.fetch, keychain, stateDir }).renew(),
    );
    expect(malformedSecondHost).toBeInstanceOf(McpNeedsLogin);
    expect(malformedSecondHost?.message).toContain("login.example.com");
    expect(tokenPosts(env, PUBLIC_LOGIN_ORIGIN).filter((r) => r.body.includes("refresh_token"))).toHaveLength(0);
  });

  test("logout to an unlisted endpoint sends nothing", async () => {
    const env = startPublicLoginEnv();
    const stateDir = makeStateDir();
    const keychain = new MemoryKeychain();
    await login(env, keychain, stateDir);
    const record = (await readIssuerRecord(keychain))!;
    await writeEntry(keychain, issuerEntry(), {
      ...record,
      revocationEndpoint: `${PUBLIC_OTHER_ORIGIN}/revoke`,
    });
    const before = env.requests.length;
    await logoutOfServer({ identity, fetch: env.fetch, keychain, stateDir });
    expect(env.requests.slice(before).some((r) => r.url.startsWith(PUBLIC_OTHER_ORIGIN))).toBe(false);
    expect(keychain.data.size).toBe(0);
  });

  test("answering no opens nothing and sends no code", async () => {
    const env = startPublicLoginEnv();
    const stateDir = makeStateDir();
    const keychain = new MemoryKeychain();
    let opened = 0;
    const err = await catchLoginError(
      loginToServer({
        identity,
        fetch: env.fetch,
        keychain,
        stateDir,
        confirm: async () => false,
        open: async () => {
          opened += 1;
        },
      }),
    );
    expect(err?.message).toBe("Login was cancelled.");
    expect(opened).toBe(0);
    expect(env.requests.some((r) => r.url.endsWith("/token"))).toBe(false);
    expect(keychain.data.size).toBe(0);
  });
});

function setupCommand(url: string): { stateDir: string; projectRoot: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "koichi-login-hosts-cmd-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const userConfig = join(base, "config.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(userConfig, JSON.stringify({ mcp: { servers: { api: { url } } } }), "utf8");
  const config = loadMcpServers({ userPath: userConfig, projectRoot, warnings: [] });
  const approvals = new OutsideApprovals(stateDir);
  for (const entry of config.servers) {
    approvals.approve(entry.item, inspectItem(entry.item, { projectRoot }), {
      clientId: "tester",
      name: "Tester",
      kind: "human",
      scopes: ["admin"],
    });
  }
  return { stateDir, projectRoot };
}

function decliningIO(): { io: McpCommandIO; out: () => string } {
  const out: string[] = [];
  const io: McpCommandIO = {
    stdout: (s) => out.push(s),
    stderr: () => {},
    interactive: true,
    confirm: async () => false,
  };
  return { io, out: () => out.join("") };
}

describe("koichi mcp login host lines", () => {
  test("prints one extra line with the other hosts, and unchanged lines for one host", async () => {
    const multiEnv = startPublicLoginEnv();
    const multiSetup = setupCommand(PUBLIC_MCP_URL);
    const multiIO = decliningIO();
    const multiRes = await runMcpCommand(["login", "api"], {
      stateDir: multiSetup.stateDir,
      projectRoot: multiSetup.projectRoot,
      io: multiIO.io,
      keychain: new MemoryKeychain(),
      fetchFor: () => multiEnv.fetch,
      openBrowser: async () => {
        throw new Error("should not open");
      },
    });
    expect(multiRes.exitCode).toBe(1);
    expect(multiIO.out()).toBe(
      "Server host: mcp.example.com\nLogin page host: login.example.com\nThis login is also sent to: api.example.com\n",
    );
    expect(multiEnv.requests.some((r) => r.url.endsWith("/token"))).toBe(false);

    const singleEnv = startPublicLoginEnv({
      tokenHost: "api",
      registrationHost: "api",
      loginPageHost: "api",
      revocationHost: "api",
    });
    const singleSetup = setupCommand(PUBLIC_MCP_URL);
    const singleIO = decliningIO();
    const singleRes = await runMcpCommand(["login", "api"], {
      stateDir: singleSetup.stateDir,
      projectRoot: singleSetup.projectRoot,
      io: singleIO.io,
      keychain: new MemoryKeychain(),
      fetchFor: () => singleEnv.fetch,
      openBrowser: async () => {
        throw new Error("should not open");
      },
    });
    expect(singleRes.exitCode).toBe(1);
    expect(singleIO.out()).toBe("Server host: mcp.example.com\nLogin page host: api.example.com\n");
  });
});
