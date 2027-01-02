import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { createCheckedFetch } from "../src/net/checked-fetch.ts";
import {
  issuerEntryName,
  issuerKeyHash,
  keyEntryName,
  loginIdentityKey,
  loginState,
  logoutOfServer,
  writeEntry,
  type LoginIdentity,
  type LoginIssuerRecord,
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

interface Env {
  mcpUrl: string;
  authUrl: string;
  failRevoke: boolean;
  revokeHits: number;
  keychain: MemoryKeychain;
  stateDir: string;
  projectRoot: string;
  userConfig: string;
  identity: LoginIdentity;
}

async function startEnv(): Promise<Env> {
  let authUrl = "";
  let mcpUrl = "";
  let rounds = 0;
  const env = {} as Env;
  env.failRevoke = false;
  env.revokeHits = 0;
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
        client_id: "client-rt79-fix-123456",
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
      rounds += 1;
      sendJson(res, 200, {
        access_token: `rt79-fix-access-${rounds}-1234567890`,
        refresh_token: `rt79-fix-refresh-${rounds}-1234567890`,
        token_type: "Bearer",
        expires_in: 3600,
      });
      return;
    }
    if (u.pathname === "/revoke" && req.method === "POST") {
      await readBody(req);
      env.revokeHits += 1;
      if (env.failRevoke) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("revocation failed");
        return;
      }
      res.writeHead(200);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  servers.push(auth);
  const mcp = createServer((req, res) => {
    const u = new URL(req.url ?? "/", mcpUrl);
    if (u.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      sendJson(res, 200, { resource: mcpUrl, authorization_servers: [authUrl] });
      return;
    }
    sendJson(res, 401, { error: "unauthorized" });
  });
  servers.push(mcp);
  await new Promise<void>((resolve) => auth.listen(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
  authUrl = `http://127.0.0.1:${(auth.address() as AddressInfo).port}`;
  mcpUrl = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}/mcp`;
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rt79-fix-unconfirmed-")));
  dirs.push(base);
  Object.assign(env, {
    mcpUrl,
    authUrl,
    keychain: new MemoryKeychain(),
    stateDir: join(base, "state"),
    projectRoot: join(base, "project"),
    userConfig: join(base, "config.json"),
    identity: { server: "api", address: mcpUrl, layer: "user" } as LoginIdentity,
  });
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

async function runCli(env: Env, args: string[]) {
  const cap = capture();
  const checked = createCheckedFetch({ allowLoopback: true });
  const result = await runMcpCommand(args, {
    stateDir: env.stateDir,
    projectRoot: env.projectRoot,
    io: cap.io,
    keychain: env.keychain,
    fetchFor: () => checked,
    openBrowser: async (url) => {
      const back = new URL(url.searchParams.get("redirect_uri")!);
      back.searchParams.set("code", "rt79-fix-code-1234567890");
      back.searchParams.set("state", url.searchParams.get("state")!);
      back.searchParams.set("iss", env.authUrl);
      await fetch(back);
    },
  });
  return { exitCode: result.exitCode, out: cap.out(), err: cap.err() };
}

async function seed(env: Env, record: LoginIssuerRecord): Promise<void> {
  const keyHash = loginIdentityKey(env.identity);
  const issuerHash = issuerKeyHash(record.issuer);
  await writeEntry(env.keychain, issuerEntryName(keyHash, issuerHash), record);
  const keyRecord: LoginKeyRecord = { v: 1, lastIssuer: record.issuer, issuers: [issuerHash] };
  await writeEntry(env.keychain, keyEntryName(keyHash), keyRecord);
}

describe("fix: logout says when revocation was not confirmed", () => {
  test("logout prints one extra line, still removes the login and exits 0", async () => {
    const env = await startEnv();
    expect((await runCli(env, ["login", "api"])).exitCode).toBe(0);
    env.failRevoke = true;
    const res = await runCli(env, ["logout", "api"]);
    const lines = res.out.trimEnd().split("\n");
    expect(res.exitCode).toBe(0);
    expect(res.out).toContain("had a login; it was removed");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/did not confirm/i);
    expect(lines[1]).toMatch(/may stay valid there until it expires/i);
    expect(await loginState({ identity: env.identity, keychain: env.keychain })).toBe("none");
    expect(env.keychain.data.size).toBe(0);
  });

  test("a direct caller that prints receives the same line", async () => {
    const env = await startEnv();
    expect((await runCli(env, ["login", "api"])).exitCode).toBe(0);
    const said: string[] = [];
    const removed = await logoutOfServer({
      identity: env.identity,
      fetch: async (url) => {
        if (new URL(String(url)).pathname === "/revoke") throw new Error("no answer");
        return createCheckedFetch({ allowLoopback: true })(url);
      },
      keychain: env.keychain,
      stateDir: env.stateDir,
      say: (message) => said.push(message),
    });
    expect(removed).toBe(1);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/did not confirm/i);
    expect(env.keychain.data.size).toBe(0);
  });

  test("nothing extra is printed when no revocation was asked", async () => {
    const env = await startEnv();
    const noEndpoint: LoginIssuerRecord = {
      v: 1,
      issuer: env.authUrl,
      tokens: {
        access_token: "rt79-fix-access-no-endpoint-1234567890",
        refresh_token: "rt79-fix-refresh-no-endpoint-1234567890",
        token_type: "Bearer",
      },
    };
    await seed(env, noEndpoint);
    const saidA: string[] = [];
    expect(
      await logoutOfServer({
        identity: env.identity,
        fetch: createCheckedFetch({ allowLoopback: true }),
        keychain: env.keychain,
        stateDir: env.stateDir,
        say: (message) => saidA.push(message),
      }),
    ).toBe(1);
    expect(saidA).toEqual([]);

    const noTokens: LoginIssuerRecord = {
      v: 1,
      issuer: env.authUrl,
      revocationEndpoint: `${env.authUrl}/revoke`,
      origins: [env.authUrl],
    };
    await seed(env, noTokens);
    const saidB: string[] = [];
    expect(
      await logoutOfServer({
        identity: env.identity,
        fetch: createCheckedFetch({ allowLoopback: true }),
        keychain: env.keychain,
        stateDir: env.stateDir,
        say: (message) => saidB.push(message),
      }),
    ).toBe(1);
    expect(saidB).toEqual([]);
    expect(env.revokeHits).toBe(0);
  });
});
