import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import type { KeychainStore } from "../src/mcp/link.ts";
import { loginIdentityKey, loginState, readCurrentLogin } from "../src/mcp/login/index.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { runMcpCommand, type McpCommandIO } from "../src/runtime/mcp-command.ts";
import { loadMcpConfigForProject } from "../src/runtime/mcp-home.ts";
import { mcpLoginIdentity } from "../src/mcp/wiring.ts";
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
  issuedAccess: string[];
  keychain: MemoryKeychain;
  stateDir: string;
  projectRoot: string;
  userConfig: string;
}

async function startEnv(): Promise<Env> {
  let authUrl = "";
  let mcpUrl = "";
  let rounds = 0;
  const issuedAccess: string[] = [];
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
    if (u.pathname === "/revoke" && req.method === "POST") {
      await readBody(req);
      res.writeHead(200);
      res.end();
      return;
    }
    if (u.pathname === "/token" && req.method === "POST") {
      await readBody(req);
      rounds += 1;
      const access = `rt79-fix-access-${rounds}-1234567890`;
      issuedAccess.push(access);
      sendJson(res, 200, {
        access_token: access,
        refresh_token: `rt79-fix-refresh-${rounds}-1234567890`,
        token_type: "Bearer",
        expires_in: 3600,
      });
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
  servers.push(auth, mcp);
  await new Promise<void>((resolve) => auth.listen(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
  authUrl = `http://127.0.0.1:${(auth.address() as AddressInfo).port}`;
  mcpUrl = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}/mcp`;
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rt79-fix-cancel-save-")));
  dirs.push(base);
  const env: Env = {
    mcpBase: mcpUrl.slice(0, mcpUrl.lastIndexOf("/")),
    issuedAccess,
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

async function loginVia(
  env: Env,
  keychain: KeychainStore = env.keychain,
  signal?: AbortSignal,
): Promise<{ exitCode: number; out: string; err: string }> {
  const cap = capture();
  const result = await runMcpCommand(["login", "api"], {
    stateDir: env.stateDir,
    projectRoot: env.projectRoot,
    io: cap.io,
    keychain,
    ...(signal ? { signal } : {}),
    openBrowser: async (url) => {
      const back = new URL(url.searchParams.get("redirect_uri")!);
      back.searchParams.set("code", "rt79-fix-code-1234567890");
      back.searchParams.set("state", url.searchParams.get("state")!);
      back.searchParams.set("iss", new URL(url).origin);
      await fetch(back);
    },
  });
  return { exitCode: result.exitCode, out: cap.out(), err: cap.err() };
}

function slowFirstRead(base: MemoryKeychain): {
  keychain: KeychainStore;
  reached: Promise<void>;
  release: () => void;
} {
  let markReached!: () => void;
  const reached = new Promise<void>((resolve) => {
    markReached = resolve;
  });
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let armed = true;
  const keychain: KeychainStore = {
    get: async (name) => {
      if (armed) {
        armed = false;
        markReached();
        await gate;
      }
      return base.get(name);
    },
    set: (name, value) => base.set(name, value),
    delete: (name) => base.delete(name),
  };
  return { keychain, reached, release: releaseGate };
}

function identityFor(env: Env) {
  const entry = loadMcpConfigForProject(env.stateDir, env.projectRoot, { userPath: env.userConfig }).servers[0]!;
  return mcpLoginIdentity(entry);
}

describe("fix: cancel while reading the keychain saves nothing", () => {
  test("a first login cancelled during the keychain read leaves no list entry", async () => {
    const env = await startEnv();
    const slow = slowFirstRead(env.keychain);
    const controller = new AbortController();
    const running = loginVia(env, slow.keychain, controller.signal);
    await slow.reached;
    controller.abort();
    slow.release();
    const result = await running;
    expect(result.exitCode).not.toBe(0);
    expect(result.err.toLowerCase()).toContain("cancel");
    expect(env.keychain.data.size).toBe(0);
    expect(await loginState({ identity: identityFor(env), keychain: env.keychain })).toBe("none");
  });

  test("a later login cancelled during the keychain read keeps the earlier login", async () => {
    const env = await startEnv();
    const first = await loginVia(env);
    expect(first.exitCode).toBe(0);
    const id = identityFor(env);
    const old = (await readCurrentLogin(env.keychain, loginIdentityKey(id)))?.issuerRecord.tokens?.access_token;
    const beforeSize = env.keychain.data.size;
    const slow = slowFirstRead(env.keychain);
    const controller = new AbortController();
    const running = loginVia(env, slow.keychain, controller.signal);
    await slow.reached;
    controller.abort();
    slow.release();
    const result = await running;
    const current = (await readCurrentLogin(env.keychain, loginIdentityKey(id)))?.issuerRecord.tokens?.access_token;
    expect(result.exitCode).not.toBe(0);
    expect(result.err.toLowerCase()).toContain("cancel");
    expect(current).toBe(old);
    expect(current).not.toBe(env.issuedAccess[1]);
    expect(env.keychain.data.size).toBe(beforeSize);
    expect(await loginState({ identity: id, keychain: env.keychain })).toBe("in");
  });
});
