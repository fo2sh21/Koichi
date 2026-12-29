import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CheckedFetch, KeychainStore } from "../src/mcp/link.ts";
import {
  createQuietLogin,
  loginIdentityKey,
  loginToServer,
  logoutOfServer,
  readCurrentLogin,
  type LoginIdentity,
} from "../src/mcp/login/index.ts";
import { saveIssuerRecord } from "../src/mcp/login/provider-shared.ts";
import { MemoryKeychain } from "./mcp-http-fixture.ts";

setDefaultTimeout(20_000);

const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((r) => {
          s.closeAllConnections?.();
          s.close(() => r());
        }),
    ),
  );
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const val = (prefix: string, n: number | string) => [prefix, "fix6", String(n), "1234567890"].join("-");

const localFetch: CheckedFetch = (url, init) => {
  const headers = new Headers(init?.headers);
  headers.set("connection", "close");
  return fetch(url, { ...init, headers, redirect: "manual" });
};

function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "koichi-login-fix6-renew-"));
  dirs.push(dir);
  return dir;
}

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

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>): Promise<{ url: string }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      void Promise.resolve(handler(req, res)).catch(() => {
        res.writeHead(500);
        res.end();
      });
    });
    servers.push(server);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function driveCallback(authUrl: URL, code: string, iss?: string): Promise<void> {
  const back = new URL(authUrl.searchParams.get("redirect_uri")!);
  back.searchParams.set("code", code);
  back.searchParams.set("state", authUrl.searchParams.get("state")!);
  if (iss) back.searchParams.set("iss", iss);
  await fetch(back);
}

async function protectedResourceHandler(authUrl: () => string) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    if (req.url?.startsWith("/.well-known/oauth-protected-resource")) {
      const host = req.headers.host ?? "";
      sendJson(res, 200, { resource: `http://${host}/mcp`, authorization_servers: [authUrl()] });
      return;
    }
    res.writeHead(404);
    res.end();
  };
}

describe("login renewal addresses", () => {
  test("renewal without fresh metadata posts the refresh to the address saved at login", async () => {
    const stateDir = makeStateDir();
    const hits: string[] = [];
    let phase = 1;
    let authUrl = "";
    const auth = await listen(async (req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const body = await readBody(req);
      if (path === "/.well-known/oauth-authorization-server" || path === "/.well-known/openid-configuration") {
        if (phase !== 1) {
          res.writeHead(404);
          res.end();
          return;
        }
        sendJson(res, 200, {
          issuer: authUrl,
          authorization_endpoint: `${authUrl}/authorize`,
          token_endpoint: `${authUrl}/custom/token`,
          registration_endpoint: `${authUrl}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
        return;
      }
      if (path === "/register") {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        sendJson(res, 201, {
          client_id: "client-renew-123456",
          redirect_uris: parsed["redirect_uris"],
          grant_types: parsed["grant_types"],
          response_types: parsed["response_types"],
          token_endpoint_auth_method: "none",
        });
        return;
      }
      if (path === "/custom/token") {
        const params = new URLSearchParams(body);
        const grant = params.get("grant_type") ?? "";
        hits.push(`${grant}:${path}`);
        const round = grant === "refresh_token" ? 2 : 1;
        sendJson(res, 200, {
          access_token: val("acc", round),
          refresh_token: val("ref", round),
          token_type: "Bearer",
          expires_in: 3600,
        });
        return;
      }
      if (path === "/token") {
        hits.push(`unexpected:${path}`);
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    authUrl = auth.url;
    const mcp = await listen(await protectedResourceHandler(() => authUrl));

    const id: LoginIdentity = { server: "api", address: `${mcp.url}/mcp`, layer: "user" };
    const keychain = new MemoryKeychain();
    await loginToServer({
      identity: id,
      fetch: localFetch,
      keychain,
      stateDir,
      confirm: async () => true,
      open: (url) => driveCallback(url, val("code", 1)),
    });
    expect(hits).toEqual(["authorization_code:/custom/token"]);

    phase = 2;
    const quiet = createQuietLogin({ identity: id, fetch: localFetch, keychain, stateDir });
    await quiet.renew();
    expect(await quiet.access()).toBe(val("acc", 2));
    expect(hits).toEqual(["authorization_code:/custom/token", "refresh_token:/custom/token"]);
  });

  test("concurrent direct renewals spend the refresh value once and a forced renewal still renews", async () => {
    const stateDir = makeStateDir();
    let refreshes = 0;
    let authUrl = "";
    const auth = await listen(async (req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const body = await readBody(req);
      if (path === "/.well-known/oauth-authorization-server") {
        sendJson(res, 200, {
          issuer: authUrl,
          authorization_endpoint: `${authUrl}/authorize`,
          token_endpoint: `${authUrl}/token`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        });
        return;
      }
      if (path === "/token") {
        const params = new URLSearchParams(body);
        const used = params.get("refresh_token");
        const round = used === val("ref", 1) ? 2 : used === val("ref", 2) ? 3 : 0;
        if (round === 0) {
          sendJson(res, 400, { error: "invalid_grant" });
          return;
        }
        refreshes += 1;
        await new Promise((r) => setTimeout(r, 40));
        sendJson(res, 200, {
          access_token: val("acc", round),
          refresh_token: val("ref", round),
          token_type: "Bearer",
          expires_in: 300,
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    authUrl = auth.url;
    const mcp = await listen(await protectedResourceHandler(() => authUrl));

    const id: LoginIdentity = { server: "api", address: `${mcp.url}/mcp`, layer: "user" };
    const keyHash = loginIdentityKey(id);
    const backing = new Map<string, string>();
    const wrap = (): KeychainStore => ({
      get: async (name) => backing.get(name) ?? null,
      set: async (name, value) => {
        backing.set(name, value);
      },
      delete: async (name) => backing.delete(name),
    });
    await saveIssuerRecord(wrap(), keyHash, {
      v: 1,
      issuer: authUrl,
      client: { client_id: "client-renew-123456", issuer: authUrl },
      tokens: {
        access_token: val("acc", 1),
        refresh_token: val("ref", 1),
        token_type: "Bearer",
        issuer: authUrl,
        expires_in: 300,
      },
      expiresAt: Date.now() + 300_000,
      expiresInMs: 300_000,
      tokenEndpoint: `${authUrl}/token`,
    });

    const q1 = createQuietLogin({ identity: id, fetch: localFetch, keychain: wrap(), stateDir });
    const q2 = createQuietLogin({ identity: id, fetch: localFetch, keychain: wrap(), stateDir });
    await Promise.all([q1.renew(), q2.renew()]);
    expect(refreshes).toBe(1);
    expect(await q1.access()).toBe(val("acc", 2));
    expect(await q2.access()).toBe(val("acc", 2));

    await q2.renew();
    expect(refreshes).toBe(2);
    expect(await q2.access()).toBe(val("acc", 3));
    await q1.renew();
    expect(refreshes).toBe(2);
    expect(await q1.access()).toBe(val("acc", 3));
  });

  test("fresh renewal metadata replaces or clears the saved revocation address", async () => {
    const stateDir = makeStateDir();
    const revokeHits: string[] = [];
    let phase = 1;
    let renewRevoke: string | null = null;
    let authUrl = "";
    let rounds = 0;
    const auth = await listen(async (req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const body = await readBody(req);
      if (path === "/.well-known/oauth-authorization-server") {
        sendJson(res, 200, {
          issuer: authUrl,
          authorization_endpoint: `${authUrl}/authorize`,
          token_endpoint: `${authUrl}/token`,
          ...(phase === 1 ? { registration_endpoint: `${authUrl}/register` } : {}),
          ...(phase === 1 ? { revocation_endpoint: `${authUrl}/old-revoke` } : {}),
          ...(phase !== 1 && renewRevoke ? { revocation_endpoint: `${authUrl}/${renewRevoke}` } : {}),
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
        return;
      }
      if (path === "/register") {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        sendJson(res, 201, {
          client_id: "client-revoke-123456",
          redirect_uris: parsed["redirect_uris"],
          grant_types: parsed["grant_types"],
          response_types: parsed["response_types"],
          token_endpoint_auth_method: "none",
        });
        return;
      }
      if (path === "/token") {
        rounds += 1;
        sendJson(res, 200, {
          access_token: val("acc", `r${rounds}`),
          refresh_token: val("ref", `r${rounds}`),
          token_type: "Bearer",
          expires_in: 3600,
        });
        return;
      }
      if (path === "/old-revoke" || path === "/new-revoke" || path === "/revoke") {
        revokeHits.push(path);
        res.writeHead(200);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    authUrl = auth.url;
    const mcp = await listen(await protectedResourceHandler(() => authUrl));

    const id: LoginIdentity = { server: "api", address: `${mcp.url}/mcp`, layer: "user" };
    const keyHash = loginIdentityKey(id);
    const keychain = new MemoryKeychain();
    const login = () =>
      loginToServer({
        identity: id,
        fetch: localFetch,
        keychain,
        stateDir,
        confirm: async () => true,
        open: (url) => driveCallback(url, val("code", 1)),
      });

    await login();
    phase = 2;
    renewRevoke = "new-revoke";
    const quiet = createQuietLogin({ identity: id, fetch: localFetch, keychain, stateDir });
    await quiet.renew();
    expect((await readCurrentLogin(keychain, keyHash))?.issuerRecord.revocationEndpoint).toBe(`${authUrl}/new-revoke`);
    await logoutOfServer({ identity: id, fetch: localFetch, keychain, stateDir });
    expect(revokeHits.length).toBeGreaterThan(0);
    expect(revokeHits.every((path) => path === "/new-revoke")).toBe(true);

    revokeHits.length = 0;
    phase = 1;
    await login();
    phase = 2;
    renewRevoke = null;
    const quietAgain = createQuietLogin({ identity: id, fetch: localFetch, keychain, stateDir });
    await quietAgain.renew();
    expect((await readCurrentLogin(keychain, keyHash))?.issuerRecord.revocationEndpoint).toBeUndefined();
    await logoutOfServer({ identity: id, fetch: localFetch, keychain, stateDir });
    expect(revokeHits).toEqual([]);
  });
});
