import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scrubSecretValuesOnlyWithFlag } from "../src/core/scrub.ts";
import { McpNeedsLogin, type CheckedFetch, type KeychainStore } from "../src/mcp/link.ts";
import {
  NO_KEYCHAIN_MESSAGE,
  assertSafeLoginUrl,
  createQuietLogin,
  loginIdentityKey,
  loginState,
  loginToServer,
  logoutOfServer,
  withLoginLock,
  wrapSecretFetch,
  type LoginIdentity,
} from "../src/mcp/login/index.ts";

const WINDOWS_LIMIT_BYTES = 2_560;
const makeVal = (prefix: string, tag: string) => [prefix, "-", tag, "-value-9876543210"].join("");

class MemoryKeychain implements KeychainStore {
  readonly data = new Map<string, string>();
  async get(name: string): Promise<string | null> {
    return this.data.get(name) ?? null;
  }
  async set(name: string, value: string): Promise<void> {
    if (Buffer.byteLength(value, "utf8") > WINDOWS_LIMIT_BYTES) {
      throw new Error("entry exceeds Windows limit");
    }
    this.data.set(name, value);
  }
  async delete(name: string): Promise<boolean> {
    return this.data.delete(name);
  }
}

async function catchError(promise: Promise<unknown>): Promise<Error | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

function withStateDir<T>(fn: (stateDir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "koichi-login-state-"));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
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

interface FakeAuthOpts {
  resourceOverride?: string;
  tokenEndpointOverride?: string;
  authEndpointOverride?: string;
  issResponseOverride?: string | null;
  expiresIn?: number;
  refreshDelayMs?: number;
  failRefreshWith?: "invalid_grant" | "network";
  secondIssuerUrl?: string;
  clientIdOverride?: string;
  accessValueOverride?: string;
  refreshValueOverride?: string;
}

interface FakeEnv {
  mcpUrl: string;
  authUrl: string;
  secondAuthUrl: string;
  opts: FakeAuthOpts;
  counts: {
    register: number;
    token: number;
    refresh: number;
    revoke: number;
    secondIssuerHits: number;
  };
  revokedValues: string[];
  issuedAccess: string[];
  issuedRefresh: string[];
  registeredRedirects: Map<string, string[]>;
  close(): Promise<void>;
  driveBrowser(url: URL, overrideState?: string): Promise<void>;
}

const openServers: Server[] = [];

afterAll(async () => {
  await Promise.all(
    openServers.map(
      (s) =>
        new Promise<void>((r) => {
          s.closeAllConnections?.();
          s.close(() => r());
        }),
    ),
  );
});

async function startFakeEnv(initialOpts: FakeAuthOpts = {}): Promise<FakeEnv> {
  const opts: FakeAuthOpts = { expiresIn: 3600, ...initialOpts };
  const counts = { register: 0, token: 0, refresh: 0, revoke: 0, secondIssuerHits: 0 };
  const revokedValues: string[] = [];
  const issuedAccess: string[] = [];
  const issuedRefresh: string[] = [];
  const registeredRedirects = new Map<string, string[]>();
  const codes = new Map<string, { redirectUri: string; clientId: string }>();
  let authUrl = "";
  let secondAuthUrl = "";
  let mcpUrl = "";

  const authServer = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", authUrl);
    if (u.pathname === "/.well-known/oauth-authorization-server") {
      sendJson(res, 200, {
        issuer: authUrl,
        authorization_endpoint: opts.authEndpointOverride ?? `${authUrl}/authorize`,
        token_endpoint: opts.tokenEndpointOverride ?? `${authUrl}/token`,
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
      counts.register += 1;
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      const clientId = opts.clientIdOverride ?? makeVal("client", String(counts.register));
      const uris = Array.isArray(body["redirect_uris"]) ? (body["redirect_uris"] as string[]) : [];
      registeredRedirects.set(clientId, uris);
      sendJson(res, 201, {
        client_id: clientId,
        redirect_uris: uris,
        grant_types: body["grant_types"],
        response_types: body["response_types"],
        token_endpoint_auth_method: "none",
        application_type: body["application_type"],
      });
      return;
    }
    if (u.pathname === "/token" && req.method === "POST") {
      counts.token += 1;
      const params = new URLSearchParams(await readBody(req));
      const grant = params.get("grant_type");
      if (grant === "authorization_code") {
        const code = params.get("code") ?? "";
        const redirectUri = params.get("redirect_uri") ?? "";
        const clientId = params.get("client_id") ?? "";
        const stored = codes.get(code);
        const allowed = registeredRedirects.get(clientId) ?? [];
        if (!stored || !allowed.includes(redirectUri) || stored.redirectUri !== redirectUri) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "redirect mismatch" });
          return;
        }
        codes.delete(code);
        const accessVal = opts.accessValueOverride ?? makeVal("acc", String(counts.token));
        const refreshVal = opts.refreshValueOverride ?? makeVal("ref", String(counts.token));
        issuedAccess.push(accessVal);
        issuedRefresh.push(refreshVal);
        sendJson(res, 200, {
          access_token: accessVal,
          refresh_token: refreshVal,
          token_type: "Bearer",
          expires_in: opts.expiresIn ?? 3600,
        });
        return;
      }
      if (grant === "refresh_token") {
        counts.refresh += 1;
        if (opts.refreshDelayMs) await new Promise((r) => setTimeout(r, opts.refreshDelayMs));
        if (opts.failRefreshWith === "invalid_grant") {
          const ref = params.get("refresh_token") ?? "";
          sendJson(res, 400, { error: "invalid_grant", error_description: `refused ${ref}` });
          return;
        }
        if (opts.failRefreshWith === "network") {
          sendJson(res, 503, { error: "server_error", error_description: "temporarily down" });
          return;
        }
        const accessVal = opts.accessValueOverride ?? makeVal("acc-r", String(counts.refresh));
        const refreshVal = opts.refreshValueOverride ?? makeVal("ref-r", String(counts.refresh));
        issuedAccess.push(accessVal);
        issuedRefresh.push(refreshVal);
        sendJson(res, 200, {
          access_token: accessVal,
          refresh_token: refreshVal,
          token_type: "Bearer",
          expires_in: opts.expiresIn ?? 3600,
        });
        return;
      }
      sendJson(res, 400, { error: "unsupported_grant_type" });
      return;
    }
    if (u.pathname === "/revoke" && req.method === "POST") {
      counts.revoke += 1;
      const params = new URLSearchParams(await readBody(req));
      const v = params.get("token");
      if (v) revokedValues.push(v);
      res.writeHead(200);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const secondAuthServer = createServer(async (req, res) => {
    counts.secondIssuerHits += 1;
    const u = new URL(req.url ?? "/", secondAuthUrl);
    if (u.pathname === "/.well-known/oauth-authorization-server") {
      sendJson(res, 200, {
        issuer: secondAuthUrl,
        authorization_endpoint: `${secondAuthUrl}/authorize`,
        token_endpoint: `${secondAuthUrl}/token`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
      return;
    }
    sendJson(res, 400, { error: "should_not_be_called" });
  });

  const mcpServer = createServer((req, res) => {
    const u = new URL(req.url ?? "/", mcpUrl);
    if (u.pathname === "/.well-known/oauth-protected-resource") {
      sendJson(res, 200, {
        resource: opts.resourceOverride ?? mcpUrl,
        authorization_servers: [opts.secondIssuerUrl ?? authUrl],
      });
      return;
    }
    sendJson(res, 401, { error: "unauthorized" });
  });

  const listen = (s: Server) =>
    new Promise<number>((resolve) => {
      openServers.push(s);
      s.listen(0, "127.0.0.1", () => resolve((s.address() as AddressInfo).port));
    });

  const [authPort, secondPort, mcpPort] = await Promise.all([
    listen(authServer),
    listen(secondAuthServer),
    listen(mcpServer),
  ]);
  authUrl = `http://127.0.0.1:${authPort}`;
  secondAuthUrl = `http://127.0.0.1:${secondPort}`;
  mcpUrl = `http://127.0.0.1:${mcpPort}`;

  const driveBrowser = async (url: URL, overrideState?: string) => {
    const redirectUri = url.searchParams.get("redirect_uri")!;
    const clientId = url.searchParams.get("client_id")!;
    const allowed = registeredRedirects.get(clientId) ?? [];
    if (!allowed.includes(redirectUri)) {
      throw new Error(`redirect_uri mismatch for client ${clientId}`);
    }
    const state = overrideState ?? url.searchParams.get("state")!;
    const code = makeVal("code", String(Date.now()));
    codes.set(code, { redirectUri, clientId });
    const back = new URL(redirectUri);
    back.searchParams.set("code", code);
    back.searchParams.set("state", state);
    const iss = opts.issResponseOverride === undefined ? authUrl : opts.issResponseOverride;
    if (iss !== null) back.searchParams.set("iss", iss);
    await fetch(back);
  };

  return {
    mcpUrl,
    authUrl,
    secondAuthUrl,
    opts,
    counts,
    revokedValues,
    issuedAccess,
    issuedRefresh,
    registeredRedirects,
    close: async () => {
      await Promise.all(
        [authServer, secondAuthServer, mcpServer].map(
          (s) =>
            new Promise<void>((r) => {
              s.closeAllConnections?.();
              s.close(() => r());
            }),
        ),
      );
    },
    driveBrowser,
  };
}

const localFetch: CheckedFetch = (url, init) => {
  const headers = new Headers(init?.headers);
  headers.set("connection", "close");
  return fetch(url, { ...init, headers, redirect: "manual" });
};

function userId(address: string, server = "demo"): LoginIdentity {
  return { server, address, layer: "user" };
}

describe("OAuth login flow", () => {
  test("completes login, confirms login host, checks state, renews on expiry, and logs out with revoke", async () => {
    const env = await startFakeEnv({ expiresIn: 3600 });
    const keychain = new MemoryKeychain();
    await withStateDir(async (stateDir) => {
      let clock = 1_000_000;
      const confirmed: Array<{ host: string; address: string }> = [];
      try {
        const id = userId(env.mcpUrl);
        expect(await loginState({ identity: id, keychain, now: () => clock })).toBe("none");

        await loginToServer({
          identity: id,
          fetch: localFetch,
          keychain,
          stateDir,
          now: () => clock,
          confirm: async (host, address) => {
            confirmed.push({ host, address });
            return true;
          },
          open: async (url) => {
            expect(confirmed).toHaveLength(1);
            expect(url.searchParams.get("code_challenge_method")).toBe("S256");
            await env.driveBrowser(url);
          },
        });

        expect(confirmed[0]!.host).toBe(new URL(env.authUrl).host);
        expect(env.counts.register).toBe(1);
        expect(env.counts.token).toBe(1);
        expect(await loginState({ identity: id, keychain, now: () => clock })).toBe("in");

        const quiet = createQuietLogin({
          identity: id,
          fetch: localFetch,
          keychain,
          stateDir,
          now: () => clock,
        });
        expect("provider" in quiet).toBe(false);
        expect(await quiet.access()).toBe(env.issuedAccess[0]);

        clock += 3_550 * 1000;
        expect(await quiet.access()).toBe(env.issuedAccess[1]);
        expect(env.counts.refresh).toBe(1);

        clock += 4_000 * 1000;
        expect(await loginState({ identity: id, keychain, now: () => clock })).toBe("expired");

        await logoutOfServer({ identity: id, fetch: localFetch, keychain, stateDir });
        expect(env.counts.revoke).toBeGreaterThanOrEqual(1);
        expect(keychain.data.size).toBe(0);
        expect(await loginState({ identity: id, keychain, now: () => clock })).toBe("none");

        clock += 6_000;
        expect(await quiet.access()).toBeUndefined();
      } finally {
        await env.close();
      }
    });
  });

  test("second login registers a fresh client with its own redirect_uri and can still renew", async () => {
    const env = await startFakeEnv();
    const keychain = new MemoryKeychain();
    await withStateDir(async (stateDir) => {
      try {
        const id = userId(env.mcpUrl);
        for (let i = 0; i < 2; i++) {
          await loginToServer({
            identity: id,
            fetch: localFetch,
            keychain,
            stateDir,
            confirm: async () => true,
            open: (url) => env.driveBrowser(url),
          });
        }
        expect(env.counts.register).toBe(2);
        const quiet = createQuietLogin({ identity: id, fetch: localFetch, keychain, stateDir });
        await quiet.renew();
        expect(env.counts.refresh).toBe(1);
        expect(await quiet.access()).toBe(env.issuedAccess[2]);
      } finally {
        await env.close();
      }
    });
  });

  test("two concurrent renewals send one request and both instances see the new value immediately", async () => {
    const env = await startFakeEnv({ refreshDelayMs: 60 });
    const keychain = new MemoryKeychain();
    await withStateDir(async (stateDir) => {
      let clock = 1_000_000;
      try {
        const id = userId(env.mcpUrl);
        await loginToServer({
          identity: id,
          fetch: localFetch,
          keychain,
          stateDir,
          now: () => clock,
          confirm: async () => true,
          open: (url) => env.driveBrowser(url),
        });
        const q1 = createQuietLogin({ identity: id, fetch: localFetch, keychain, stateDir, now: () => clock });
        const q2 = createQuietLogin({ identity: id, fetch: localFetch, keychain, stateDir, now: () => clock });
        // Prime both caches with the old value before renewing.
        expect(await q1.access()).toBe(env.issuedAccess[0]);
        expect(await q2.access()).toBe(env.issuedAccess[0]);

        await Promise.all([q1.renew(), q2.renew()]);
        expect(env.counts.refresh).toBe(1);
        // With the clock frozen inside the 5s re-check window, q2 must already see the new value.
        expect(await q1.access()).toBe(env.issuedAccess[1]);
        expect(await q2.access()).toBe(env.issuedAccess[1]);
      } finally {
        await env.close();
      }
    });
  });

  test("renewal stops without writing back if logout happened while waiting for the lock", async () => {
    const env = await startFakeEnv();
    const keychain = new MemoryKeychain();
    await withStateDir(async (stateDir) => {
      try {
        const id = userId(env.mcpUrl);
        await loginToServer({
          identity: id,
          fetch: localFetch,
          keychain,
          stateDir,
          confirm: async () => true,
          open: (url) => env.driveBrowser(url),
        });
        const quiet = createQuietLogin({ identity: id, fetch: localFetch, keychain, stateDir });
        expect(await quiet.access()).toBe(env.issuedAccess[0]);

        let releaseLock!: () => void;
        let lockHeld!: () => void;
        const heldReady = new Promise<void>((r) => {
          lockHeld = r;
        });
        const lockGate = new Promise<void>((r) => {
          releaseLock = r;
        });

        const keyHash = loginIdentityKey(id);
        const holder = withLoginLock(stateDir, keyHash, async () => {
          lockHeld();
          await lockGate;
          keychain.data.clear();
        });
        await heldReady;

        const renewErrPromise = catchError(quiet.renew());
        releaseLock();
        await holder;

        const renewErr = await renewErrPromise;
        expect(renewErr).toBeInstanceOf(McpNeedsLogin);
        expect(env.counts.refresh).toBe(0);
        expect(keychain.data.size).toBe(0);
      } finally {
        await env.close();
      }
    });
  });

  test("ends login immediately if callback listener times out during confirm", async () => {
    const env = await startFakeEnv();
    const keychain = new MemoryKeychain();
    await withStateDir(async (stateDir) => {
      try {
        const err = await catchError(
          loginToServer({
            identity: userId(env.mcpUrl),
            fetch: localFetch,
            keychain,
            stateDir,
            callbackTimeoutMs: 40,
            confirm: () => new Promise<boolean>(() => {}),
            open: async () => {},
          }),
        );
        expect(err?.message).toContain("timed out");
      } finally {
        await env.close();
      }
    });
  });

  test("falls back to say when browser cannot open", async () => {
    const env = await startFakeEnv();
    const keychain = new MemoryKeychain();
    await withStateDir(async (stateDir) => {
      const messages: string[] = [];
      try {
        await loginToServer({
          identity: userId(env.mcpUrl),
          fetch: localFetch,
          keychain,
          stateDir,
          confirm: async () => true,
          open: async (url) => {
            void env.driveBrowser(url);
            throw new Error("no browser");
          },
          say: (msg) => messages.push(msg),
        });
        expect(messages).toHaveLength(1);
        expect(messages[0]).toContain("Open this address in your browser");
      } finally {
        await env.close();
      }
    });
  });

  test("refuses second issuer after login without sending old values", async () => {
    const env = await startFakeEnv();
    const keychain = new MemoryKeychain();
    await withStateDir(async (stateDir) => {
      try {
        const id = userId(env.mcpUrl);
        await loginToServer({
          identity: id,
          fetch: localFetch,
          keychain,
          stateDir,
          confirm: async () => true,
          open: (url) => env.driveBrowser(url),
        });
        env.opts.secondIssuerUrl = env.secondAuthUrl;
        const quiet = createQuietLogin({ identity: id, fetch: localFetch, keychain, stateDir });
        const err = await catchError(quiet.renew());
        expect(err).toBeInstanceOf(McpNeedsLogin);
        expect(env.counts.refresh).toBe(0);
        expect(env.counts.secondIssuerHits).toBe(1);
      } finally {
        await env.close();
      }
    });
  });

  test("refuses wrong iss from callback before exchanging code", async () => {
    const env = await startFakeEnv({ issResponseOverride: "https://attacker.example" });
    const keychain = new MemoryKeychain();
    await withStateDir(async (stateDir) => {
      try {
        const err = await catchError(
          loginToServer({
            identity: userId(env.mcpUrl),
            fetch: localFetch,
            keychain,
            stateDir,
            confirm: async () => true,
            open: (url) => env.driveBrowser(url),
          }),
        );
        expect(err?.message).toContain("did not confirm its login issuer");
        expect(env.counts.token).toBe(0);
        expect(keychain.data.size).toBe(0);
      } finally {
        await env.close();
      }
    });
  });

  test("ignores wrong state and completes only on right state", async () => {
    const env = await startFakeEnv();
    const keychain = new MemoryKeychain();
    await withStateDir(async (stateDir) => {
      try {
        await loginToServer({
          identity: userId(env.mcpUrl),
          fetch: localFetch,
          keychain,
          stateDir,
          confirm: async () => true,
          open: async (url) => {
            await env.driveBrowser(url, "wrong-state-attempt");
            await env.driveBrowser(url);
          },
        });
        expect(env.counts.token).toBe(1);
      } finally {
        await env.close();
      }
    });
  });

  test("refuses unsafe login page addresses (javascript, file, public http)", async () => {
    await withStateDir(async (stateDir) => {
      for (const badEndpoint of [
        "javascript:alert(1)",
        "file:///etc/passwd",
        "http://public.example.com/authorize",
      ]) {
        const env = await startFakeEnv({ authEndpointOverride: badEndpoint });
        const keychain = new MemoryKeychain();
        let opened = false;
        try {
          const err = await catchError(
            loginToServer({
              identity: userId(env.mcpUrl),
              fetch: localFetch,
              keychain,
              stateDir,
              confirm: async () => true,
              open: async () => {
                opened = true;
              },
            }),
          );
          expect(err).toBeDefined();
          expect(opened).toBe(false);
        } finally {
          await env.close();
        }
      }
    });
  });

  test("remote server cannot point login page or token endpoint to loopback", async () => {
    expect(() => assertSafeLoginUrl("http://127.0.0.1/token", "token endpoint", false)).toThrow();
    expect(() => assertSafeLoginUrl("https://127.0.0.1/token", "token endpoint", false)).toThrow();
    expect(assertSafeLoginUrl("http://127.0.0.1/token", "token endpoint", true).hostname).toBe("127.0.0.1");

    await withStateDir(async (stateDir) => {
      for (const bad of [
        { authorization_endpoint: "http://127.0.0.1:9999/auth", token_endpoint: "https://auth.example.com/token" },
        { authorization_endpoint: "https://auth.example.com/auth", token_endpoint: "http://127.0.0.1:9999/token" },
      ]) {
        const fakeRemoteFetch: CheckedFetch = async (url) => {
          const u = new URL(String(url));
          if (u.pathname === "/.well-known/oauth-protected-resource") {
            return new Response(
              JSON.stringify({ resource: "https://remote.example.com/mcp", authorization_servers: ["https://auth.example.com"] }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (u.pathname === "/.well-known/oauth-authorization-server") {
            return new Response(
              JSON.stringify({
                issuer: "https://auth.example.com",
                authorization_endpoint: bad.authorization_endpoint,
                token_endpoint: bad.token_endpoint,
                registration_endpoint: "https://auth.example.com/register",
                response_types_supported: ["code"],
                code_challenge_methods_supported: ["S256"],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response("not found", { status: 404 });
        };
        const keychain = new MemoryKeychain();
        const err = await catchError(
          loginToServer({
            identity: userId("https://remote.example.com/mcp"),
            fetch: fakeRemoteFetch,
            keychain,
            stateDir,
            confirm: async () => true,
            open: async () => {},
          }),
        );
        expect(err?.message).toContain("this computer");
      }
    });
  });

  test("does not register client_id with scrubber and refuses short tokens", async () => {
    const env = await startFakeEnv({ clientIdOverride: "function" });
    const keychain = new MemoryKeychain();
    await withStateDir(async (stateDir) => {
      try {
        await loginToServer({
          identity: userId(env.mcpUrl),
          fetch: localFetch,
          keychain,
          stateDir,
          confirm: async () => true,
          open: (url) => env.driveBrowser(url),
        });
        expect(scrubSecretValuesOnlyWithFlag("function example() {}").out).toBe("function example() {}");
      } finally {
        await env.close();
      }
    });

    const shortEnv = await startFakeEnv({ accessValueOverride: "short-val" });
    const shortKeychain = new MemoryKeychain();
    await withStateDir(async (stateDir) => {
      try {
        const err = await catchError(
          loginToServer({
            identity: userId(shortEnv.mcpUrl),
            fetch: localFetch,
            keychain: shortKeychain,
            stateDir,
            confirm: async () => true,
            open: (url) => shortEnv.driveBrowser(url),
          }),
        );
        expect(err?.message).toBe("the login server sent an unusable token");
        expect(shortKeychain.data.size).toBe(0);
      } finally {
        await shortEnv.close();
      }
    });

    const shortRefreshEnv = await startFakeEnv({ refreshValueOverride: "short-ref" });
    const shortRefreshKeychain = new MemoryKeychain();
    await withStateDir(async (stateDir) => {
      try {
        const err = await catchError(
          loginToServer({
            identity: userId(shortRefreshEnv.mcpUrl),
            fetch: localFetch,
            keychain: shortRefreshKeychain,
            stateDir,
            confirm: async () => true,
            open: (url) => shortRefreshEnv.driveBrowser(url),
          }),
        );
        expect(err?.message).toBe("the login server sent an unusable token");
        expect(shortRefreshKeychain.data.size).toBe(0);
      } finally {
        await shortRefreshEnv.close();
      }
    });
  });

  test("wrapSecretFetch times out stalled response bodies and honors caller abort", async () => {
    const slowBodyFetch: CheckedFetch = async (_url, init) => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"partial":'));
          init?.signal?.addEventListener("abort", () => controller.error(init.signal!.reason));
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
    };
    const wrapped = wrapSecretFetch(slowBodyFetch, { allowLoopback: true, timeoutMs: 50 });
    const err = await catchError(wrapped("http://127.0.0.1:9/token"));
    expect(err?.message).toContain("did not answer in time");

    const controller = new AbortController();
    const wrappedAbort = wrapSecretFetch(slowBodyFetch, { allowLoopback: true, timeoutMs: 5_000 });
    const abortPromise = catchError(wrappedAbort("http://127.0.0.1:9/token", { signal: controller.signal }));
    controller.abort(new Error("caller stopped"));
    const abortErr = await abortPromise;
    expect(abortErr).toBeDefined();
  });

  test("refuses protected-resource metadata naming another server", async () => {
    const env = await startFakeEnv({ resourceOverride: "https://other.example.com/mcp" });
    const keychain = new MemoryKeychain();
    await withStateDir(async (stateDir) => {
      try {
        const err = await catchError(
          loginToServer({
            identity: userId(env.mcpUrl),
            fetch: localFetch,
            keychain,
            stateDir,
            confirm: async () => true,
            open: async () => {},
          }),
        );
        expect(err?.message).toContain("do not match");
        expect(env.counts.register).toBe(0);
      } finally {
        await env.close();
      }
    });
  });

  test("refuses issuer metadata with token endpoint on plain public http", async () => {
    const env = await startFakeEnv({ tokenEndpointOverride: "http://public.example.com/token" });
    const keychain = new MemoryKeychain();
    await withStateDir(async (stateDir) => {
      try {
        const err = await catchError(
          loginToServer({
            identity: userId(env.mcpUrl),
            fetch: localFetch,
            keychain,
            stateDir,
            confirm: async () => true,
            open: async () => {},
          }),
        );
        expect(err?.message).toContain("https");
        expect(env.counts.register).toBe(0);
      } finally {
        await env.close();
      }
    });
  });

  test("invalid_grant clears login without leaking value; network error keeps login", async () => {
    const env = await startFakeEnv();
    const keychain = new MemoryKeychain();
    await withStateDir(async (stateDir) => {
      try {
        const id = userId(env.mcpUrl);
        await loginToServer({
          identity: id,
          fetch: localFetch,
          keychain,
          stateDir,
          confirm: async () => true,
          open: (url) => env.driveBrowser(url),
        });
        const quiet = createQuietLogin({ identity: id, fetch: localFetch, keychain, stateDir });

        env.opts.failRefreshWith = "network";
        const netErr = await catchError(quiet.renew());
        expect(netErr).toBeDefined();
        expect(netErr!.message).not.toContain(env.issuedRefresh[0]!);
        expect(await loginState({ identity: id, keychain })).toBe("in");

        env.opts.failRefreshWith = "invalid_grant";
        const grantErr = await catchError(quiet.renew());
        expect(grantErr).toBeInstanceOf(McpNeedsLogin);
        expect(grantErr!.message).not.toContain(env.issuedRefresh[0]!);
        expect(grantErr!.message).not.toContain(env.issuedAccess[0]!);
        expect(await loginState({ identity: id, keychain })).toBe("none");
        expect(keychain.data.size).toBe(0);
      } finally {
        await env.close();
      }
    });
  });

  test("a failed early renewal keeps the still valid login, but a cleared login is not used again", async () => {
    const env = await startFakeEnv({ expiresIn: 3600 });
    const keychain = new MemoryKeychain();
    await withStateDir(async (stateDir) => {
      let clock = 1_000_000;
      const now = () => clock;
      try {
        const id = userId(env.mcpUrl);
        await loginToServer({
          identity: id,
          fetch: localFetch,
          keychain,
          stateDir,
          now,
          confirm: async () => true,
          open: (url) => env.driveBrowser(url),
        });
        const quiet = createQuietLogin({ identity: id, fetch: localFetch, keychain, stateDir, now });
        env.opts.failRefreshWith = "network";
        clock += 3_550 * 1000;
        expect(await quiet.access()).toBe(env.issuedAccess[0]);
        env.opts.failRefreshWith = "invalid_grant";
        expect(await catchError(quiet.access())).toBeInstanceOf(McpNeedsLogin);
        expect(await loginState({ identity: id, keychain, now })).toBe("none");
      } finally {
        await env.close();
      }
    });
  });

  test("refuses cleanly when keychain is absent", async () => {
    await withStateDir(async (stateDir) => {
      const id = userId("https://mcp.example.com/api");
      const e1 = await catchError(loginState({ identity: id, keychain: null }));
      const e2 = await catchError(logoutOfServer({ identity: id, fetch: localFetch, keychain: null, stateDir }));
      const e3 = await catchError(
        loginToServer({ identity: id, fetch: localFetch, keychain: null, stateDir, confirm: async () => true }),
      );
      expect(e1?.message).toBe(NO_KEYCHAIN_MESSAGE);
      expect(e2?.message).toBe(NO_KEYCHAIN_MESSAGE);
      expect(e3?.message).toBe(NO_KEYCHAIN_MESSAGE);
    });
  });

  test("same-named project server never gets the user server login", async () => {
    const env = await startFakeEnv();
    const keychain = new MemoryKeychain();
    const projectDir = mkdtempSync(join(tmpdir(), "koichi-login-proj-"));
    await withStateDir(async (stateDir) => {
      try {
        await loginToServer({
          identity: userId(env.mcpUrl, "docs"),
          fetch: localFetch,
          keychain,
          stateDir,
          confirm: async () => true,
          open: (url) => env.driveBrowser(url),
        });
        const projLogin = createQuietLogin({
          identity: { server: "docs", address: env.mcpUrl, layer: "project", projectRoot: projectDir },
          fetch: localFetch,
          keychain,
          stateDir,
        });
        expect(await projLogin.access()).toBeUndefined();
        const err = await catchError(projLogin.renew());
        expect(err).toBeInstanceOf(McpNeedsLogin);
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
        await env.close();
      }
    });
  });
});
