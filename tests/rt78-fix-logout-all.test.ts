import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { loadMcpConfigForProject } from "../src/runtime/mcp-home.ts";
import { mcpLoginIdentity } from "../src/mcp/wiring.ts";
import { createCheckedFetch } from "../src/net/checked-fetch.ts";
import {
  issuerEntryName,
  issuerKeyHash,
  keyEntryName,
  loginIdentityKey,
  loginState,
  loginToServer,
  logoutOfServer,
  writeEntry,
  type LoginIdentity,
  type LoginIssuerRecord,
  type LoginKeyRecord,
} from "../src/mcp/login/index.ts";
import type { KeychainStore } from "../src/mcp/link.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { runMcpCommand, type McpCommandIO } from "../src/runtime/mcp-command.ts";
import { MemoryKeychain } from "./mcp-http-fixture.ts";

setDefaultTimeout(20_000);

const dirs: string[] = [];
const servers: Server[] = [];
const savedUserConfig = process.env[USER_CONFIG_ENV];

afterEach(async () => {
  if (savedUserConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = savedUserConfig;
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections?.();
          s.close(() => resolve());
        }),
    ),
  );
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(text)) });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

interface Env {
  mcpBase: string;
  authUrl: string;
  keychain: MemoryKeychain;
  stateDir: string;
  projectRoot: string;
  userConfig: string;
  revokes: string[];
  issuedAccess: string[];
  issuedRefresh: string[];
}

async function startEnv(): Promise<Env> {
  const revokes: string[] = [];
  const issuedAccess: string[] = [];
  const issuedRefresh: string[] = [];
  let authUrl = "";
  let mcpUrl = "";
  let rounds = 0;
  const auth = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", authUrl);
    if (u.pathname === "/.well-known/oauth-authorization-server") {
      sendJson(res, 200, {
        issuer: authUrl,
        authorization_endpoint: `${authUrl}/authorize`,
        token_endpoint: `${authUrl}/token`,
        registration_endpoint: `${authUrl}/register`,
        revocation_endpoint: `${authUrl}/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        authorization_response_iss_parameter_supported: true,
      });
      return;
    }
    if (u.pathname === "/register" && req.method === "POST") {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      sendJson(res, 201, {
        client_id: "client-rt78-fix-logout-123456",
        redirect_uris: body["redirect_uris"],
        grant_types: body["grant_types"],
        response_types: body["response_types"],
        token_endpoint_auth_method: "none",
        application_type: body["application_type"],
      });
      return;
    }
    if (u.pathname === "/revoke" && req.method === "POST") {
      const params = new URLSearchParams(await readBody(req));
      revokes.push(params.get("token") ?? "");
      res.writeHead(200);
      res.end();
      return;
    }
    if (u.pathname === "/token" && req.method === "POST") {
      await readBody(req);
      rounds += 1;
      const access = `rt78-fix-logout-access-${rounds}-1234567890`;
      const refresh = `rt78-fix-logout-refresh-${rounds}-1234567890`;
      issuedAccess.push(access);
      issuedRefresh.push(refresh);
      sendJson(res, 200, { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600 });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const mcp = createServer((req, res) => {
    const u = new URL(req.url ?? "/", mcpUrl);
    if (u.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      sendJson(res, 200, { resource: mcpUrl, authorization_servers: [authUrl] });
      return;
    }
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized" }));
  });
  await new Promise<void>((resolve) => auth.listen(0, "127.0.0.1", resolve));
  servers.push(auth);
  authUrl = `http://127.0.0.1:${(auth.address() as AddressInfo).port}`;
  await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
  servers.push(mcp);
  const mcpBase = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}`;
  mcpUrl = `${mcpBase}/mcp`;
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rt78-fix-logout-")));
  dirs.push(base);
  return {
    mcpBase,
    authUrl,
    keychain: new MemoryKeychain(),
    stateDir: join(base, "state"),
    projectRoot: join(base, "project"),
    userConfig: join(base, "config.json"),
    revokes,
    issuedAccess,
    issuedRefresh,
  };
}

function writeConfig(env: Env, url: string): void {
  writeFileSync(env.userConfig, JSON.stringify({ mcp: { servers: { api: { url } } } }), "utf8");
  process.env[USER_CONFIG_ENV] = env.userConfig;
}

function approve(env: Env): void {
  const entry = loadMcpConfigForProject(env.stateDir, env.projectRoot, { userPath: env.userConfig }).servers[0]!;
  new OutsideApprovals(env.stateDir).approve(entry.item, inspectItem(entry.item, { projectRoot: env.projectRoot }), {
    clientId: "tester",
    name: "Tester",
    kind: "human",
    scopes: ["admin"],
  });
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const io: McpCommandIO = {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    interactive: true,
    confirm: async () => true,
  };
  return { io, out: () => out.join(""), err: () => err.join("") };
}

async function runCmd(env: Env, args: string[], projectRoot = env.projectRoot, keychain: KeychainStore = env.keychain) {
  const cap = capture();
  const result = await runMcpCommand(args, {
    stateDir: env.stateDir,
    projectRoot,
    io: cap.io,
    keychain,
    openBrowser: async (url) => {
      const back = new URL(url.searchParams.get("redirect_uri")!);
      back.searchParams.set("code", `rt78-fix-logout-code-${Date.now()}-1234567890`);
      back.searchParams.set("state", url.searchParams.get("state")!);
      back.searchParams.set("iss", new URL(url).origin);
      await fetch(back);
    },
  });
  return { exitCode: result.exitCode, out: cap.out(), err: cap.err() };
}

function identityFor(env: Env, address: string): LoginIdentity {
  return { server: "api", address, layer: "user" };
}

async function loginDirect(env: Env, identity: LoginIdentity): Promise<void> {
  const fetchFn = createCheckedFetch({ allowLoopback: true });
  await loginToServer({
    identity,
    fetch: fetchFn,
    keychain: env.keychain,
    stateDir: env.stateDir,
    confirm: async () => true,
    open: async (url) => {
      const back = new URL(url.searchParams.get("redirect_uri")!);
      back.searchParams.set("code", `rt78-fix-logout-code-${Date.now()}-1234567890`);
      back.searchParams.set("state", url.searchParams.get("state")!);
      back.searchParams.set("iss", new URL(url).origin);
      await fetch(back);
    },
  });
}

async function loginAt(env: Env, url: string): Promise<void> {
  writeConfig(env, url);
  approve(env);
  const res = await runCmd(env, ["login", "api"]);
  expect(res.exitCode).toBe(0);
}

describe("fix: logout removes every saved login of that server", () => {
  test("logout after the server address changes removes and revokes the old login", async () => {
    const env = await startEnv();
    await loginAt(env, `${env.mcpBase}/mcp`);
    const oldIdentity = identityFor(env, `${env.mcpBase}/mcp`);
    expect(await loginState({ identity: oldIdentity, keychain: env.keychain })).toBe("in");

    writeConfig(env, `${env.mcpBase}/mcp2`);
    const res = await runCmd(env, ["logout", "api"]);
    expect(res.exitCode).toBe(0);
    expect(res.out).toContain("removed");
    expect(res.out).not.toContain("had no login");
    expect(await loginState({ identity: oldIdentity, keychain: env.keychain })).toBe("none");
    expect(env.revokes).toContain(env.issuedAccess[0]!);
    expect(env.revokes).toContain(env.issuedRefresh[0]!);
    expect(env.keychain.data.size).toBe(0);
  });

  test("logout removes all logins saved for that server at different addresses", async () => {
    const env = await startEnv();
    const first = `${env.mcpBase}/mcp`;
    const second = `${env.mcpBase}/mcp?v=2`;
    await loginAt(env, first);
    await loginAt(env, second);
    expect(await loginState({ identity: identityFor(env, first), keychain: env.keychain })).toBe("in");
    expect(await loginState({ identity: identityFor(env, second), keychain: env.keychain })).toBe("in");

    writeConfig(env, second);
    const res = await runCmd(env, ["logout", "api"]);
    expect(res.exitCode).toBe(0);
    expect(res.out).toContain("removed");
    expect(await loginState({ identity: identityFor(env, first), keychain: env.keychain })).toBe("none");
    expect(await loginState({ identity: identityFor(env, second), keychain: env.keychain })).toBe("none");
    expect(env.revokes).toEqual(expect.arrayContaining([env.issuedAccess[0]!, env.issuedRefresh[0]!, env.issuedAccess[1]!, env.issuedRefresh[1]!]));
    expect(env.keychain.data.size).toBe(0);
  });

  test("logout leaves the same server name in another project untouched", async () => {
    const env = await startEnv();
    const projectB = realpathSync(mkdtempSync(join(tmpdir(), "rt78-fix-logout-b-")));
    dirs.push(projectB);
    await loginAt(env, `${env.mcpBase}/mcp`);
    const idA = identityFor(env, `${env.mcpBase}/mcp`);
    const idB: LoginIdentity = {
      server: "api",
      address: `${env.mcpBase}/mcp`,
      layer: "project",
      projectRoot: projectB,
    };
    await loginDirect(env, idB);
    expect(await loginState({ identity: idA, keychain: env.keychain })).toBe("in");
    expect(await loginState({ identity: idB, keychain: env.keychain })).toBe("in");

    const logoutA = await runCmd(env, ["logout", "api"]);
    expect(logoutA.exitCode).toBe(0);
    expect(await loginState({ identity: idA, keychain: env.keychain })).toBe("none");
    expect(await loginState({ identity: idB, keychain: env.keychain })).toBe("in");
    expect(env.revokes).not.toContain(env.issuedAccess[1]!);
    expect(env.keychain.data.size).toBeGreaterThan(0);
  });

  test("an unlisted old login is listed on read and later removed by logout, with opaque key names", async () => {
    const env = await startEnv();
    const oldAddress = `${env.mcpBase}/mcp`;
    const oldIdentity = identityFor(env, oldAddress);
    const keyHash = loginIdentityKey(oldIdentity);
    const record: LoginIssuerRecord = {
      v: 1,
      issuer: env.authUrl,
      client: { client_id: "client-rt78-legacy-123456" },
      tokens: {
        access_token: "rt78-fix-legacy-access-1234567890",
        refresh_token: "rt78-fix-legacy-refresh-1234567890",
        token_type: "Bearer",
      },
      origins: [env.authUrl],
      revocationEndpoint: `${env.authUrl}/revoke`,
    };
    await writeEntry(env.keychain, issuerEntryName(keyHash, issuerKeyHash(env.authUrl)), record);
    const keyRecord: LoginKeyRecord = { v: 1, lastIssuer: env.authUrl, issuers: [issuerKeyHash(env.authUrl)] };
    await writeEntry(env.keychain, keyEntryName(keyHash), keyRecord);

    expect(await loginState({ identity: oldIdentity, keychain: env.keychain })).toBe("in");
    for (const key of env.keychain.data.keys()) {
      expect(key).not.toContain("api");
      expect(key).not.toContain("127.0.0.1");
      expect(key).not.toContain("rt78");
      expect(key).not.toContain("legacy");
    }

    writeConfig(env, `${env.mcpBase}/mcp2`);
    const res = await runCmd(env, ["logout", "api"]);
    expect(res.exitCode).toBe(0);
    expect(await loginState({ identity: oldIdentity, keychain: env.keychain })).toBe("none");
    expect(env.revokes).toContain("rt78-fix-legacy-access-1234567890");
    expect(env.revokes).toContain("rt78-fix-legacy-refresh-1234567890");
    expect(env.keychain.data.size).toBe(0);
  });

  test("a failed removal still removes the other logins and reports the failure", async () => {
    const env = await startEnv();
    const first = `${env.mcpBase}/mcp`;
    const second = `${env.mcpBase}/mcp?v=2`;
    await loginAt(env, first);
    await loginAt(env, second);
    const firstKey = loginIdentityKey(identityFor(env, first));
    const blocked = issuerEntryName(firstKey, issuerKeyHash(env.authUrl));
    const failing: KeychainStore = {
      get: (name) => env.keychain.get(name),
      set: (name, value) => env.keychain.set(name, value),
      delete: async (name) => {
        if (name === blocked || name.startsWith(`${blocked}:`)) throw new Error("delete refused");
        return env.keychain.delete(name);
      },
    };

    writeConfig(env, second);
    const res = await runCmd(env, ["logout", "api"], env.projectRoot, failing);
    expect(res.exitCode).not.toBe(0);
    expect(res.err.length).toBeGreaterThan(0);
    expect(await loginState({ identity: identityFor(env, second), keychain: env.keychain })).toBe("none");
    expect(await loginState({ identity: identityFor(env, first), keychain: env.keychain })).toBe("in");
  });

  test("logoutOfServer reports the number of removed logins", async () => {
    const env = await startEnv();
    const first = `${env.mcpBase}/mcp`;
    const second = `${env.mcpBase}/mcp?v=2`;
    await loginAt(env, first);
    await loginAt(env, second);
    const removed = await logoutOfServer({
      identity: identityFor(env, second),
      fetch: createCheckedFetch({ allowLoopback: true }),
      keychain: env.keychain,
      stateDir: env.stateDir,
    });
    expect(removed).toBe(2);
    expect(env.keychain.data.size).toBe(0);
  });

  test("a list that can't be written keeps an earlier login usable and stops a new one before it is saved", async () => {
    const env = await startEnv();
    const address = `${env.mcpBase}/mcp`;
    const identity = identityFor(env, address);
    await loginAt(env, address);
    const noList = new MemoryKeychain();
    for (const [name, value] of env.keychain.data) if (!name.startsWith("mcp:s:")) noList.data.set(name, value);
    const failing: KeychainStore = {
      get: (name) => noList.get(name),
      set: async (name, value) => {
        if (name.startsWith("mcp:s:")) throw new Error("write refused");
        return noList.set(name, value);
      },
      delete: (name) => noList.delete(name),
    };
    expect(await loginState({ identity, keychain: failing })).toBe("in");

    const other = `${env.mcpBase}/mcp?v=2`;
    writeConfig(env, other);
    approve(env);
    const res = await runCmd(env, ["login", "api"], env.projectRoot, failing);
    expect(res.exitCode).not.toBe(0);
    expect(await loginState({ identity: identityFor(env, other), keychain: noList })).toBe("none");
  });
});
