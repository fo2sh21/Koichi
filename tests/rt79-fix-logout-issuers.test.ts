import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { createCheckedFetch } from "../src/net/checked-fetch.ts";
import type { KeychainStore } from "../src/mcp/link.ts";
import {
  issuerEntryName,
  issuerKeyHash,
  keyEntryName,
  loginIdentityKey,
  loginState,
  logoutOfServer,
  writeEntry,
  type LoginKeyRecord,
} from "../src/mcp/login/index.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { runMcpCommand, type McpCommandIO } from "../src/runtime/mcp-command.ts";
import { loadMcpConfigForProject } from "../src/runtime/mcp-home.ts";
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

interface AuthState {
  url: string;
  issuedAccess: string[];
  issuedRefresh: string[];
  revoked: string[];
  revokedAt: number[];
  revokeHits: number;
  hangRevoke: boolean;
  rounds: number;
}

function authState(): AuthState {
  return {
    url: "",
    issuedAccess: [],
    issuedRefresh: [],
    revoked: [],
    revokedAt: [],
    revokeHits: 0,
    hangRevoke: false,
    rounds: 0,
  };
}

interface Env {
  mcpUrl: string;
  authA: AuthState;
  authB: AuthState;
  setIssuer: (which: "A" | "B") => void;
  keychain: MemoryKeychain;
  stateDir: string;
  projectRoot: string;
  userConfig: string;
}

async function startEnv(): Promise<Env> {
  const stateA = authState();
  const stateB = authState();
  let issuer: "A" | "B" = "A";
  let mcpUrl = "";
  let seq = 0;
  const makeAuth = (state: AuthState) => {
    const server = createServer(async (req, res) => {
      const u = new URL(req.url ?? "/", state.url);
      if (u.pathname === "/.well-known/oauth-authorization-server") {
        sendJson(res, 200, {
          issuer: state.url,
          authorization_endpoint: `${state.url}/authorize`,
          token_endpoint: `${state.url}/token`,
          registration_endpoint: `${state.url}/register`,
          revocation_endpoint: `${state.url}/revoke`,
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
          client_id: `client-${state.url}-${Date.now()}-123456`,
          redirect_uris: body["redirect_uris"],
          grant_types: body["grant_types"],
          response_types: body["response_types"],
          token_endpoint_auth_method: "none",
          application_type: body["application_type"],
        });
        return;
      }
      if (u.pathname === "/token" && req.method === "POST") {
        await readBody(req);
        seq += 1;
        state.rounds += 1;
        const access = `rt79-fix-access-${state.rounds}-${seq}-1234567890`;
        const refresh = `rt79-fix-refresh-${state.rounds}-${seq}-1234567890`;
        state.issuedAccess.push(access);
        state.issuedRefresh.push(refresh);
        sendJson(res, 200, { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600 });
        return;
      }
      if (u.pathname === "/revoke" && req.method === "POST") {
        const params = new URLSearchParams(await readBody(req));
        state.revokeHits += 1;
        if (state.hangRevoke) return;
        state.revoked.push(params.get("token") ?? "");
        state.revokedAt.push(Date.now());
        res.writeHead(200);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(server);
    return server;
  };

  const serverA = makeAuth(stateA);
  const serverB = makeAuth(stateB);
  await new Promise<void>((resolve) => serverA.listen(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => serverB.listen(0, "127.0.0.1", resolve));
  stateA.url = `http://127.0.0.1:${(serverA.address() as AddressInfo).port}`;
  stateB.url = `http://127.0.0.1:${(serverB.address() as AddressInfo).port}`;

  const mcp = createServer((req, res) => {
    const u = new URL(req.url ?? "/", mcpUrl);
    if (u.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      sendJson(res, 200, { resource: mcpUrl, authorization_servers: [issuer === "A" ? stateA.url : stateB.url] });
      return;
    }
    sendJson(res, 401, { error: "unauthorized" });
  });
  servers.push(mcp);
  await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
  mcpUrl = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}/mcp`;

  const base = realpathSync(mkdtempSync(join(tmpdir(), "rt79-fix-issuers-")));
  dirs.push(base);
  const env: Env = {
    mcpUrl,
    authA: stateA,
    authB: stateB,
    setIssuer: (which) => {
      issuer = which;
    },
    keychain: new MemoryKeychain(),
    stateDir: join(base, "state"),
    projectRoot: join(base, "project"),
    userConfig: join(base, "config.json"),
  };
  writeFileSync(env.userConfig, JSON.stringify({ mcp: { servers: { api: { url: mcpUrl } } } }), "utf8");
  process.env[USER_CONFIG_ENV] = env.userConfig;
  const entry = loadMcpConfigForProject(env.stateDir, env.projectRoot, { userPath: env.userConfig }).servers[0]!;
  new OutsideApprovals(env.stateDir).approve(entry.item, inspectItem(entry.item, { projectRoot: env.projectRoot }), {
    clientId: "tester",
    name: "Tester",
    kind: "human",
    scopes: ["admin"],
  });
  return env;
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

async function runCli(env: Env, args: string[], keychain: KeychainStore = env.keychain) {
  const cap = capture();
  const checked = createCheckedFetch({ allowLoopback: true });
  const result = await runMcpCommand(args, {
    stateDir: env.stateDir,
    projectRoot: env.projectRoot,
    io: cap.io,
    keychain,
    fetchFor: () => checked,
    openBrowser: async (url) => {
      const back = new URL(url.searchParams.get("redirect_uri")!);
      back.searchParams.set("code", "rt79-fix-code-1234567890");
      back.searchParams.set("state", url.searchParams.get("state")!);
      back.searchParams.set("iss", url.origin === env.authB.url ? env.authB.url : env.authA.url);
      await fetch(back);
    },
  });
  return { exitCode: result.exitCode, out: cap.out(), err: cap.err() };
}

describe("fix: logout revokes every saved issuer of a login", () => {
  test("logout revokes the earlier login service and the current one", async () => {
    const env = await startEnv();
    expect((await runCli(env, ["login", "api"])).exitCode).toBe(0);
    env.setIssuer("B");
    expect((await runCli(env, ["login", "api"])).exitCode).toBe(0);
    const res = await runCli(env, ["logout", "api"]);
    expect(res.exitCode).toBe(0);
    expect(env.authA.revoked).toEqual(expect.arrayContaining([...env.authA.issuedAccess, ...env.authA.issuedRefresh]));
    expect(env.authB.revoked).toEqual(expect.arrayContaining([...env.authB.issuedAccess, ...env.authB.issuedRefresh]));
    expect(env.keychain.data.size).toBe(0);
  });

  test("an unreachable earlier login service does not hold up revoking the current one", async () => {
    const env = await startEnv();
    expect((await runCli(env, ["login", "api"])).exitCode).toBe(0);
    env.setIssuer("B");
    expect((await runCli(env, ["login", "api"])).exitCode).toBe(0);
    env.authA.hangRevoke = true;
    const startedAt = Date.now();
    const res = await runCli(env, ["logout", "api"]);
    const elapsedB = env.authB.revokedAt[0]! - startedAt;
    expect(res.exitCode).toBe(0);
    expect(env.authA.revokeHits).toBeGreaterThanOrEqual(1);
    expect(env.authB.revoked).toEqual(expect.arrayContaining([...env.authB.issuedAccess, ...env.authB.issuedRefresh]));
    expect(elapsedB).toBeLessThan(1_500);
    expect(env.keychain.data.size).toBe(0);
  });

  test("a damaged issuer record is removed without sending a revocation", async () => {
    const env = await startEnv();
    const identity = { server: "api", address: env.mcpUrl, layer: "user" } as const;
    const keyHash = loginIdentityKey(identity);
    const issuer = env.authA.url;
    const issuerHash = issuerKeyHash(issuer);
    await writeEntry(env.keychain, issuerEntryName(keyHash, issuerHash), {
      v: 1,
      issuer,
      tokens: "damaged",
      revocationEndpoint: `${issuer}/revoke`,
      origins: [issuer],
    });
    const keyRecord: LoginKeyRecord = { v: 1, lastIssuer: issuer, issuers: [issuerHash] };
    await writeEntry(env.keychain, keyEntryName(keyHash), keyRecord);
    const removed = await logoutOfServer({
      identity,
      fetch: createCheckedFetch({ allowLoopback: true }),
      keychain: env.keychain,
      stateDir: env.stateDir,
    });
    expect(removed).toBe(1);
    expect(env.authA.revokeHits).toBe(0);
    expect(env.keychain.data.size).toBe(0);
    expect(await loginState({ identity, keychain: env.keychain })).toBe("none");
  });
});
