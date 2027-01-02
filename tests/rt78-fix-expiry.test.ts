import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckedFetch } from "../src/net/checked-fetch.ts";
import {
  createQuietLogin,
  issuerEntryName,
  issuerKeyHash,
  loginIdentityKey,
  loginState,
  loginToServer,
  readCurrentLogin,
  readEntry,
  writeEntry,
  type LoginIdentity,
  type LoginIssuerRecord,
} from "../src/mcp/login/index.ts";
import { MemoryKeychain } from "./mcp-http-fixture.ts";

setDefaultTimeout(20_000);

const dirs: string[] = [];
const servers: Server[] = [];
const checkedFetch = createCheckedFetch({ allowLoopback: true });

afterEach(async () => {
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

function val(prefix: string, tag: string): string {
  return [prefix, "fix", tag, "1234567890"].join("-");
}

interface Env {
  mcpUrl: string;
  authUrl: string;
  expiresIn: number | null;
  tokenCalls: Array<{ grant: string }>;
  keychain: MemoryKeychain;
  stateDir: string;
  identity: LoginIdentity;
  login(): Promise<void>;
  quiet(): ReturnType<typeof createQuietLogin>;
}

async function startEnv(expiresIn: number | null): Promise<Env> {
  const tokenCalls: Array<{ grant: string }> = [];
  const registered = new Map<string, string[]>();
  const codes = new Map<string, { redirectUri: string; clientId: string }>();
  let authUrl = "";
  let mcpUrl = "";
  let tokenCount = 0;

  const authServer = createServer(async (req, res) => {
    const body = await readBody(req);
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
      const parsed = JSON.parse(body) as Record<string, unknown>;
      const clientId = "client-rt78-fix-exp-123456";
      const uris = Array.isArray(parsed["redirect_uris"]) ? (parsed["redirect_uris"] as string[]) : [];
      registered.set(clientId, uris);
      sendJson(res, 201, {
        client_id: clientId,
        redirect_uris: uris,
        grant_types: parsed["grant_types"],
        response_types: parsed["response_types"],
        token_endpoint_auth_method: "none",
        application_type: parsed["application_type"],
      });
      return;
    }
    if (u.pathname === "/token" && req.method === "POST") {
      const params = new URLSearchParams(body);
      const grant = params.get("grant_type") ?? "";
      tokenCalls.push({ grant });
      if (grant === "authorization_code") {
        const code = params.get("code") ?? "";
        const redirectUri = params.get("redirect_uri") ?? "";
        const clientId = params.get("client_id") ?? "";
        const stored = codes.get(code);
        if (!stored || !(registered.get(clientId) ?? []).includes(redirectUri) || stored.redirectUri !== redirectUri) {
          sendJson(res, 400, { error: "invalid_grant" });
          return;
        }
        codes.delete(code);
      }
      tokenCount += 1;
      sendJson(res, 200, {
        access_token: val("acc", String(tokenCount)),
        refresh_token: val("ref", String(tokenCount)),
        token_type: "Bearer",
        ...(expiresIn === null ? {} : { expires_in: expiresIn }),
      });
      return;
    }
    if (u.pathname === "/revoke") {
      res.writeHead(200);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const mcpServer = createServer((req, res) => {
    const u = new URL(req.url ?? "/", mcpUrl);
    if (u.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      sendJson(res, 200, { resource: mcpUrl, authorization_servers: [authUrl] });
      return;
    }
    sendJson(res, 401, { error: "unauthorized" });
  });

  const listen = (s: Server) =>
    new Promise<number>((resolve) => {
      servers.push(s);
      s.listen(0, "127.0.0.1", () => resolve((s.address() as AddressInfo).port));
    });
  const [authPort, mcpPort] = await Promise.all([listen(authServer), listen(mcpServer)]);
  authUrl = `http://127.0.0.1:${authPort}`;
  mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`;
  const stateDir = mkdtempSync(join(tmpdir(), "rt78-fix-exp-"));
  dirs.push(stateDir);
  const identity: LoginIdentity = { server: "api", address: mcpUrl, layer: "user" };
  const keychain = new MemoryKeychain();
  return {
    mcpUrl,
    authUrl,
    expiresIn,
    tokenCalls,
    keychain,
    stateDir,
    identity,
    login: async () => {
      await loginToServer({
        identity,
        fetch: checkedFetch,
        keychain,
        stateDir,
        confirm: async () => true,
        open: async (url) => {
          const redirectUri = url.searchParams.get("redirect_uri")!;
          const clientId = url.searchParams.get("client_id")!;
          const code = val("code", String(Date.now()));
          codes.set(code, { redirectUri, clientId });
          const back = new URL(redirectUri);
          back.searchParams.set("code", code);
          back.searchParams.set("state", url.searchParams.get("state")!);
          back.searchParams.set("iss", authUrl);
          await fetch(back);
        },
      });
    },
    quiet: () => createQuietLogin({ identity, fetch: checkedFetch, keychain, stateDir }),
  };
}

describe("fix: a huge expiry counts as no expiry", () => {
  for (const [tag, expiresIn] of [
    ["infinite product", 1e308],
    ["past the largest date", 9e12],
  ] as const) {
    test(`${tag} is stored without expiry, reports in and does not renew on a fresh access`, async () => {
      const env = await startEnv(expiresIn);
      await env.login();
      const record = await readCurrentLogin(env.keychain, loginIdentityKey(env.identity));
      const beforeAccess = record?.issuerRecord.tokens?.access_token;
      const state = await loginState({ identity: env.identity, keychain: env.keychain });
      const fresh = env.quiet();
      const access = await fresh.access();
      const refreshCalls = env.tokenCalls.filter((c) => c.grant === "refresh_token").length;
      expect({
        state,
        storedExpiresAt: String(record?.issuerRecord.expiresAt),
        storedExpiresInMs: String(record?.issuerRecord.expiresInMs),
        refreshCalls,
        freshAccessIsInitial: access === beforeAccess,
      }).toEqual({
        state: "in",
        storedExpiresAt: "undefined",
        storedExpiresInMs: "undefined",
        refreshCalls: 0,
        freshAccessIsInitial: true,
      });
    });
  }

  test("a record already saved with null expiry is read as having no expiry", async () => {
    const env = await startEnv(3600);
    await env.login();
    const keyHash = loginIdentityKey(env.identity);
    const entryName = issuerEntryName(keyHash, issuerKeyHash(env.authUrl));
    const record = (await readEntry<LoginIssuerRecord>(env.keychain, entryName))!;
    await writeEntry(env.keychain, entryName, {
      ...record,
      expiresAt: null as unknown as number,
      expiresInMs: null as unknown as number,
    });
    expect(await loginState({ identity: env.identity, keychain: env.keychain })).toBe("in");
    const current = await readCurrentLogin(env.keychain, keyHash);
    expect(current?.issuerRecord.expiresAt).toBeUndefined();
    expect(current?.issuerRecord.expiresInMs).toBeUndefined();
    const access = await env.quiet().access();
    expect(access).toBe(record.tokens?.access_token);
    expect(env.tokenCalls.filter((c) => c.grant === "refresh_token")).toHaveLength(0);
  });
});
