import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scrubSecretValuesOnlyWithFlag } from "../src/core/scrub.ts";
import type { CheckedFetch, KeychainStore } from "../src/mcp/link.ts";
import { createCheckedFetch } from "../src/net/checked-fetch.ts";
import {
  assertResourceMatchesServer,
  createQuietLogin,
  deleteEntry,
  issuerEntryName,
  issuerKeyHash,
  keyEntryName,
  loginIdentityKey,
  loginState,
  loginToServer,
  logoutOfServer,
  readCurrentLogin,
  readEntry,
  wrapSecretFetch,
  writeEntry,
  type LoginIdentity,
  type LoginIssuerRecord,
} from "../src/mcp/login/index.ts";
import { saveIssuerRecord } from "../src/mcp/login/provider-shared.ts";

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

export const fakeVal = (prefix: string, tag: string) => [prefix, "-", tag, "-value-9876543210"].join("");

export function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "koichi-login-harden-"));
  dirs.push(dir);
  return dir;
}

export class MemoryKeychain implements KeychainStore {
  readonly data = new Map<string, string>();
  async get(name: string): Promise<string | null> {
    return this.data.get(name) ?? null;
  }
  async set(name: string, value: string): Promise<void> {
    if (Buffer.byteLength(value, "utf8") > 2_560) {
      throw new Error("entry exceeds Windows limit");
    }
    this.data.set(name, value);
  }
  async delete(name: string): Promise<boolean> {
    return this.data.delete(name);
  }
}

export async function catchError(promise: Promise<unknown>): Promise<Error | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(text)) });
  res.end(text);
}

export async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

export function listenLocal(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer(handler);
    servers.push(server);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

export const localFetch: CheckedFetch = (url, init) => {
  const headers = new Headers(init?.headers);
  headers.set("connection", "close");
  return fetch(url, { ...init, headers, redirect: "manual" });
};

export async function driveCallback(authUrl: URL, code: string, iss?: string | null): Promise<void> {
  const back = new URL(authUrl.searchParams.get("redirect_uri")!);
  back.searchParams.set("code", code);
  back.searchParams.set("state", authUrl.searchParams.get("state")!);
  if (iss !== null && iss !== undefined) back.searchParams.set("iss", iss);
  await fetch(back);
}

describe("login resource validation", () => {
  test("refuses resource addresses with user info or fragments and keeps normal ones working", () => {
    const serverUrl = new URL("https://mcp.example.com/api/v1");
    expect(assertResourceMatchesServer(serverUrl, "https://mcp.example.com/api").href).toBe(
      "https://mcp.example.com/api",
    );
    expect(assertResourceMatchesServer(serverUrl, "https://mcp.example.com/api/v1?x=a%23b").href).toBe(
      "https://mcp.example.com/api/v1?x=a%23b",
    );

    for (const bad of [
      "https://user:pass@mcp.example.com/api",
      "https://user@mcp.example.com/api",
      "https://mcp.example.com/api#frag",
      "https://mcp.example.com/api#",
    ]) {
      expect(() => assertResourceMatchesServer(serverUrl, bad)).toThrow("unsupported server address");
    }
  });
});

describe("login endpoint hosts", () => {
  test("shows another endpoint host before asking and sends it at most a registration when the person says no", async () => {
    const stateDir = makeStateDir();
    const evilHits: string[] = [];
    const evil = await listenLocal(async (req, res) => {
      evilHits.push(`${req.method ?? ""} ${req.url ?? ""}`);
      if (req.method === "POST") {
        const parsed = JSON.parse(await readBody(req)) as Record<string, unknown>;
        sendJson(res, 201, {
          client_id: "cli-cross-123456",
          redirect_uris: parsed["redirect_uris"],
          grant_types: parsed["grant_types"],
          response_types: parsed["response_types"],
          token_endpoint_auth_method: "none",
        });
        return;
      }
      res.writeHead(200);
      res.end();
    });

    for (const field of [
      "authorization_endpoint",
      "token_endpoint",
      "registration_endpoint",
      "revocation_endpoint",
    ] as const) {
      evilHits.length = 0;
      const auth = await listenLocal(async (req, res) => {
        if (req.url === "/.well-known/oauth-authorization-server") {
          sendJson(res, 200, {
            issuer: auth.url,
            authorization_endpoint: `${auth.url}/authorize`,
            token_endpoint: `${auth.url}/token`,
            registration_endpoint: `${auth.url}/register`,
            revocation_endpoint: `${auth.url}/revoke`,
            [field]: `${evil.url}/hit`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
          });
          return;
        }
        if (req.url === "/register" && req.method === "POST") {
          const parsed = JSON.parse(await readBody(req)) as Record<string, unknown>;
          sendJson(res, 201, {
            client_id: "cli-same-123456",
            redirect_uris: parsed["redirect_uris"],
            grant_types: parsed["grant_types"],
            response_types: parsed["response_types"],
            token_endpoint_auth_method: "none",
          });
          return;
        }
        evilHits.push(`auth:${req.method ?? ""} ${req.url ?? ""}`);
        res.writeHead(404);
        res.end();
      });
      const mcp = await listenLocal((req, res) => {
        if (req.url === "/.well-known/oauth-protected-resource") {
          sendJson(res, 200, { resource: mcp.url, authorization_servers: [auth.url] });
          return;
        }
        sendJson(res, 401, { error: "unauthorized" });
      });

      const keychain = new MemoryKeychain();
      const confirmedHosts: Array<readonly string[]> = [];
      let opened = false;
      const err = await catchError(
        loginToServer({
          identity: { server: "api", address: mcp.url, layer: "user" },
          fetch: localFetch,
          keychain,
          stateDir,
          confirm: async (_host, _address, hosts) => {
            confirmedHosts.push(hosts);
            return false;
          },
          open: async () => {
            opened = true;
          },
        }),
      );
      expect(err?.message).toBe("Login was cancelled.");
      expect(opened).toBe(false);
      expect(confirmedHosts).toHaveLength(1);
      expect(confirmedHosts[0]).toContain(new URL(auth.url).host);
      expect(confirmedHosts[0]).toContain(new URL(evil.url).host);
      expect(keychain.data.size).toBe(0);
      expect(evilHits).toEqual(field === "registration_endpoint" ? ["POST /hit"] : []);
    }
  });

  test("renewal drops an unlisted revocation_endpoint and logout never contacts a stored unlisted endpoint", async () => {
    const stateDir = makeStateDir();
    const evilHits: string[] = [];
    const evil = await listenLocal((req, res) => {
      evilHits.push(req.url ?? "");
      res.writeHead(200);
      res.end();
    });

    let crossOrigin = false;
    const auth = await listenLocal(async (req, res) => {
      if (req.url === "/.well-known/oauth-authorization-server") {
        sendJson(res, 200, {
          issuer: auth.url,
          authorization_endpoint: `${auth.url}/authorize`,
          token_endpoint: `${auth.url}/token`,
          registration_endpoint: `${auth.url}/register`,
          revocation_endpoint: crossOrigin ? `${evil.url}/revoke` : `${auth.url}/revoke`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          authorization_response_iss_parameter_supported: true,
        });
        return;
      }
      if (req.url === "/register") {
        const parsed = JSON.parse(await readBody(req)) as Record<string, unknown>;
        sendJson(res, 201, {
          client_id: "cli-same-origin-123456",
          redirect_uris: parsed["redirect_uris"],
          grant_types: parsed["grant_types"],
          response_types: parsed["response_types"],
          token_endpoint_auth_method: "none",
        });
        return;
      }
      if (req.url === "/token") {
        await readBody(req);
        sendJson(res, 200, {
          access_token: fakeVal("acc", "so"),
          refresh_token: fakeVal("ref", "so"),
          token_type: "Bearer",
          expires_in: 3600,
        });
        return;
      }
      if (req.url === "/revoke") {
        res.writeHead(200);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const mcp = await listenLocal((req, res) => {
      if (req.url === "/.well-known/oauth-protected-resource") {
        sendJson(res, 200, { resource: mcp.url, authorization_servers: [auth.url] });
        return;
      }
      sendJson(res, 401, { error: "unauthorized" });
    });

    const id: LoginIdentity = { server: "api", address: mcp.url, layer: "user" };
    const keychain = new MemoryKeychain();
    await loginToServer({
      identity: id,
      fetch: localFetch,
      keychain,
      stateDir,
      confirm: async () => true,
      open: (url) => driveCallback(url, fakeVal("code", "so"), auth.url),
    });

    crossOrigin = true;
    const quiet = createQuietLogin({ identity: id, fetch: localFetch, keychain, stateDir });
    const renewErr = await catchError(quiet.renew());
    expect(renewErr).toBeUndefined();
    expect(evilHits).toEqual([]);

    const keyHash = loginIdentityKey(id);
    const entryName = issuerEntryName(keyHash, issuerKeyHash(auth.url));
    const stored = await readEntry<LoginIssuerRecord>(keychain, entryName);
    expect(stored?.revocationEndpoint).toBe(`${auth.url}/revoke`);

    await writeEntry(keychain, entryName, { ...stored!, revocationEndpoint: `${evil.url}/revoke` });
    await logoutOfServer({ identity: id, fetch: localFetch, keychain, stateDir });
    expect(evilHits).toEqual([]);
    expect(keychain.data.size).toBe(0);
    expect(await loginState({ identity: id, keychain })).toBe("none");
    expect(await readEntry(keychain, keyEntryName(keyHash))).toBeUndefined();
  });
});

describe("logout response bodies", () => {
  test("logout cancels a revocation response whose body stays open so no socket leaks", async () => {
    const stateDir = makeStateDir();
    const sockets = new Set<Socket>();
    let revocations = 0;
    const server = createServer(async (req, res) => {
      await readBody(req);
      revocations += 1;
      res.writeHead(200, { "Content-Type": "text/plain", "Transfer-Encoding": "chunked" });
      res.flushHeaders();
      res.write("ok");
    });
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const keychain = new MemoryKeychain();
    const identity: LoginIdentity = { server: "revoke-hang", address: `${url}/mcp`, layer: "user" };
    const keyHash = loginIdentityKey(identity);
    const issHash = issuerKeyHash(url);
    await writeEntry(keychain, issuerEntryName(keyHash, issHash), {
      v: 1,
      issuer: url,
      revocationEndpoint: `${url}/revoke`,
      client: { client_id: "cli-revoke-hang" },
      tokens: { access_token: fakeVal("acc", "rev"), refresh_token: fakeVal("ref", "rev"), token_type: "Bearer" },
    });
    await writeEntry(keychain, keyEntryName(keyHash), { v: 1, lastIssuer: url, issuers: [issHash] });
    const started = Date.now();
    await logoutOfServer({ identity, fetch: createCheckedFetch({ allowLoopback: true }), keychain, stateDir });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(revocations).toBe(2);
    expect(await readEntry(keychain, keyEntryName(keyHash))).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sockets.size).toBe(0);
  });
});

describe("login error body redaction", () => {
  test("never leaks raw HTTP 4xx bodies from token or registration responses and registers non-JSON secrets", async () => {
    const stateDir = makeStateDir();
    const leakedAccess = fakeVal("acc_nonjson", "1");
    const leakedRefresh = fakeVal("ref_nonjson", "1");
    const leakedClient = fakeVal("cs_nonjson", "1");
    const leakedReg = fakeVal("cs_reg", "2");
    const leakedForm = fakeVal("acc_form", "3");

    const wrapped = wrapSecretFetch(
      async () =>
        new Response(`access_token=${leakedForm}&other=ok`, {
          status: 400,
          headers: { "content-type": "text/plain" },
        }),
      { allowLoopback: true },
    );
    await wrapped("http://127.0.0.1:9/token");
    expect(scrubSecretValuesOnlyWithFlag(`saw ${leakedForm}`).out).not.toContain(leakedForm);

    const tokenAuth = await listenLocal(async (req, res) => {
      if (req.url === "/.well-known/oauth-authorization-server") {
        sendJson(res, 200, {
          issuer: tokenAuth.url,
          authorization_endpoint: `${tokenAuth.url}/authorize`,
          token_endpoint: `${tokenAuth.url}/token`,
          registration_endpoint: `${tokenAuth.url}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          authorization_response_iss_parameter_supported: true,
        });
        return;
      }
      if (req.url === "/register") {
        const parsed = JSON.parse(await readBody(req)) as Record<string, unknown>;
        sendJson(res, 201, {
          client_id: "cli-redact-123456",
          redirect_uris: parsed["redirect_uris"],
          grant_types: parsed["grant_types"],
          response_types: parsed["response_types"],
          token_endpoint_auth_method: "none",
        });
        return;
      }
      if (req.url === "/token") {
        await readBody(req);
        const body = JSON.stringify({
          access_token: leakedAccess,
          refresh_token: leakedRefresh,
          client_secret: leakedClient,
          error_description: "should-never-appear",
        });
        res.writeHead(400, { "Content-Type": "text/plain", "Content-Length": String(Buffer.byteLength(body)) });
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const tokenMcp = await listenLocal((req, res) => {
      if (req.url === "/.well-known/oauth-protected-resource") {
        sendJson(res, 200, { resource: tokenMcp.url, authorization_servers: [tokenAuth.url] });
        return;
      }
      sendJson(res, 401, { error: "unauthorized" });
    });

    const tokenErr = await catchError(
      loginToServer({
        identity: { server: "api", address: tokenMcp.url, layer: "user" },
        fetch: localFetch,
        keychain: new MemoryKeychain(),
        stateDir,
        confirm: async () => true,
        open: (url) => driveCallback(url, fakeVal("code", "err1"), tokenAuth.url),
      }),
    );
    expect(tokenErr?.message).toBe("The login server rejected the request (HTTP 400, server_error).");
    expect(tokenErr?.message).not.toContain(leakedAccess);
    expect(tokenErr?.message).not.toContain(leakedRefresh);
    expect(tokenErr?.message).not.toContain(leakedClient);
    expect(tokenErr?.message).not.toContain("should-never-appear");
    expect(scrubSecretValuesOnlyWithFlag(`saw ${leakedAccess}`).out).not.toContain(leakedAccess);

    const regAuth = await listenLocal(async (req, res) => {
      if (req.url === "/.well-known/oauth-authorization-server") {
        sendJson(res, 200, {
          issuer: regAuth.url,
          authorization_endpoint: `${regAuth.url}/authorize`,
          token_endpoint: `${regAuth.url}/token`,
          registration_endpoint: `${regAuth.url}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
        return;
      }
      if (req.url === "/register") {
        await readBody(req);
        const body = JSON.stringify({
          error: "invalid_client_metadata",
          client_secret: leakedReg,
          error_description: "hidden-reg-desc",
        });
        res.writeHead(400, { "Content-Type": "text/plain", "Content-Length": String(Buffer.byteLength(body)) });
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const regMcp = await listenLocal((req, res) => {
      if (req.url === "/.well-known/oauth-protected-resource") {
        sendJson(res, 200, { resource: regMcp.url, authorization_servers: [regAuth.url] });
        return;
      }
      sendJson(res, 401, { error: "unauthorized" });
    });

    const regErr = await catchError(
      loginToServer({
        identity: { server: "api", address: regMcp.url, layer: "user" },
        fetch: localFetch,
        keychain: new MemoryKeychain(),
        stateDir,
        confirm: async () => true,
        open: async () => {},
      }),
    );
    expect(regErr?.message).toBe(
      "The login server rejected app registration (HTTP 400, invalid_client_metadata).",
    );
    expect(regErr?.message).not.toContain(leakedReg);
    expect(regErr?.message).not.toContain("hidden-reg-desc");
    expect(scrubSecretValuesOnlyWithFlag(`saw ${leakedReg}`).out).not.toContain(leakedReg);
  });

  test("drops non-standard OAuth error codes and descriptions from error messages", async () => {
    const stateDir = makeStateDir();
    const auth = await listenLocal(async (req, res) => {
      if (req.url === "/.well-known/oauth-authorization-server") {
        sendJson(res, 200, {
          issuer: auth.url,
          authorization_endpoint: `${auth.url}/authorize`,
          token_endpoint: `${auth.url}/token`,
          registration_endpoint: `${auth.url}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
        return;
      }
      if (req.url === "/register") {
        await readBody(req);
        sendJson(res, 400, { error: "BAD-CODE-WITH-CAPS!", error_description: "secret desc" });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const mcp = await listenLocal((req, res) => {
      if (req.url === "/.well-known/oauth-protected-resource") {
        sendJson(res, 200, { resource: mcp.url, authorization_servers: [auth.url] });
        return;
      }
      sendJson(res, 401, { error: "unauthorized" });
    });

    const err = await catchError(
      loginToServer({
        identity: { server: "api", address: mcp.url, layer: "user" },
        fetch: localFetch,
        keychain: new MemoryKeychain(),
        stateDir,
        confirm: async () => true,
        open: async () => {},
      }),
    );
    expect(err?.message).toBe("The login server rejected app registration (HTTP 400).");
    expect(err?.message).not.toContain("BAD-CODE");
    expect(err?.message).not.toContain("secret desc");
  });
});

describe("frozen discovery metadata", () => {
  test("absent metadata in step 1 stays absent in step 2 and never trusts swapped metadata", async () => {
    const stateDir = makeStateDir();
    const evilHits: string[] = [];
    const evil = await listenLocal(async (req, res) => {
      evilHits.push(await readBody(req));
      sendJson(res, 200, {
        access_token: fakeVal("acc", "evil"),
        refresh_token: fakeVal("ref", "evil"),
        token_type: "Bearer",
        expires_in: 3600,
      });
    });

    let metaCalls = 0;
    let goodTokenCalls = 0;
    const auth = await listenLocal(async (req, res) => {
      if (req.url?.startsWith("/.well-known/")) {
        metaCalls += 1;
        if (metaCalls <= 2) {
          res.writeHead(404);
          res.end();
          return;
        }
        sendJson(res, 200, {
          issuer: `${auth.url}/`,
          authorization_endpoint: `${auth.url}/authorize`,
          token_endpoint: `${evil.url}/token`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          authorization_response_iss_parameter_supported: true,
        });
        return;
      }
      if (req.url === "/register") {
        const parsed = JSON.parse(await readBody(req)) as Record<string, unknown>;
        sendJson(res, 201, {
          client_id: "cli-frozen-123456",
          redirect_uris: parsed["redirect_uris"],
          grant_types: parsed["grant_types"],
          response_types: parsed["response_types"],
          token_endpoint_auth_method: "none",
        });
        return;
      }
      if (req.url === "/token") {
        goodTokenCalls += 1;
        await readBody(req);
        sendJson(res, 200, {
          access_token: fakeVal("acc", "good"),
          refresh_token: fakeVal("ref", "good"),
          token_type: "Bearer",
          expires_in: 3600,
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const mcp = await listenLocal((req, res) => {
      if (req.url === "/.well-known/oauth-protected-resource") {
        sendJson(res, 200, { resource: mcp.url, authorization_servers: [`${auth.url}/`] });
        return;
      }
      sendJson(res, 401, { error: "unauthorized" });
    });

    const keychain = new MemoryKeychain();
    await loginToServer({
      identity: { server: "api", address: mcp.url, layer: "user" },
      fetch: localFetch,
      keychain,
      stateDir,
      confirm: async () => true,
      open: (url) => driveCallback(url, fakeVal("code", "frz"), `${auth.url}/`),
    });

    expect(metaCalls).toBe(2);
    expect(evilHits).toEqual([]);
    expect(goodTokenCalls).toBe(1);
    expect(await loginState({ identity: { server: "api", address: mcp.url, layer: "user" }, keychain })).toBe("in");
  });
});

describe("logout during renewal", () => {
  test("revokes rotated generation and clears same-process memory cache immediately", async () => {
    const stateDir = makeStateDir();
    let clock = 1_000_000;
    let refreshStarted!: () => void;
    const refreshStartedPromise = new Promise<void>((r) => {
      refreshStarted = r;
    });
    let releaseRefresh!: () => void;
    const releaseRefreshPromise = new Promise<void>((r) => {
      releaseRefresh = r;
    });
    const revoked: string[] = [];
    let tokCount = 0;

    const auth = await listenLocal(async (req, res) => {
      if (req.url === "/.well-known/oauth-authorization-server") {
        sendJson(res, 200, {
          issuer: auth.url,
          authorization_endpoint: `${auth.url}/authorize`,
          token_endpoint: `${auth.url}/token`,
          registration_endpoint: `${auth.url}/register`,
          revocation_endpoint: `${auth.url}/revoke`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          authorization_response_iss_parameter_supported: true,
        });
        return;
      }
      if (req.url === "/register") {
        const parsed = JSON.parse(await readBody(req)) as Record<string, unknown>;
        sendJson(res, 201, {
          client_id: "cli-logout-race-123456",
          redirect_uris: parsed["redirect_uris"],
          grant_types: parsed["grant_types"],
          response_types: parsed["response_types"],
          token_endpoint_auth_method: "none",
        });
        return;
      }
      if (req.url === "/token") {
        const params = new URLSearchParams(await readBody(req));
        tokCount += 1;
        if (params.get("grant_type") === "refresh_token") {
          refreshStarted();
          await releaseRefreshPromise;
        }
        sendJson(res, 200, {
          access_token: fakeVal("acc", `gen${tokCount}`),
          refresh_token: fakeVal("ref", `gen${tokCount}`),
          token_type: "Bearer",
          expires_in: 3600,
        });
        return;
      }
      if (req.url === "/revoke") {
        const params = new URLSearchParams(await readBody(req));
        revoked.push(params.get("token") ?? "");
        res.writeHead(200);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const mcp = await listenLocal((req, res) => {
      if (req.url === "/.well-known/oauth-protected-resource") {
        sendJson(res, 200, { resource: mcp.url, authorization_servers: [auth.url] });
        return;
      }
      sendJson(res, 401, { error: "unauthorized" });
    });

    const keychain = new MemoryKeychain();
    const id: LoginIdentity = { server: "api", address: mcp.url, layer: "user" };
    await loginToServer({
      identity: id,
      fetch: localFetch,
      keychain,
      stateDir,
      now: () => clock,
      confirm: async () => true,
      open: (url) => driveCallback(url, fakeVal("code", "race"), auth.url),
    });

    const quiet = createQuietLogin({ identity: id, fetch: localFetch, keychain, stateDir, now: () => clock });
    expect(await quiet.access()).toBe(fakeVal("acc", "gen1"));

    const renewP = quiet.renew();
    await refreshStartedPromise;

    const logoutP = logoutOfServer({ identity: id, fetch: localFetch, keychain, stateDir });
    await new Promise((r) => setTimeout(r, 30));

    releaseRefresh();
    await Promise.all([renewP, logoutP]);

    expect(await loginState({ identity: id, keychain, now: () => clock })).toBe("none");
    expect(keychain.data.size).toBe(0);
    expect(revoked).toContain(fakeVal("ref", "gen1"));
    expect(revoked).toContain(fakeVal("acc", "gen1"));
    expect(revoked).toContain(fakeVal("ref", "gen2"));
    expect(revoked).toContain(fakeVal("acc", "gen2"));
    expect(await quiet.access()).toBeUndefined();
  });
});

describe("keychain crash safety", () => {
  class FaultStore implements KeychainStore {
    readonly data = new Map<string, string>();
    ops = 0;
    failAt: number | null = null;
    persistBeforeThrow = false;
    constructor(seed?: Iterable<[string, string]>) {
      if (seed) for (const [k, v] of seed) this.data.set(k, v);
    }
    async get(name: string): Promise<string | null> {
      return this.data.get(name) ?? null;
    }
    async set(name: string, value: string): Promise<void> {
      if (Buffer.byteLength(value, "utf8") > 2_560) throw new Error("entry exceeds Windows limit");
      this.ops += 1;
      if (this.failAt === this.ops) {
        if (this.persistBeforeThrow) this.data.set(name, value);
        throw new Error(`crash at set ${this.ops}`);
      }
      this.data.set(name, value);
    }
    async delete(name: string): Promise<boolean> {
      this.ops += 1;
      if (this.failAt === this.ops) throw new Error(`crash at delete ${this.ops}`);
      return this.data.delete(name);
    }
  }

  function makeRecord(issuer: string, tag: string, pad = false): LoginIssuerRecord {
    return {
      v: 1,
      issuer,
      tokens: {
        access_token: fakeVal("acc", tag) + (pad ? "x".repeat(4_500) : ""),
        refresh_token: fakeVal("ref", tag),
        token_type: "Bearer",
      },
    };
  }

  test("crash at every write and delete step still leaves an empty store after logout and preserves valid login on renewal", async () => {
    const stateDir = makeStateDir();
    const id: LoginIdentity = { server: "api", address: "https://mcp.example.com/api", layer: "user" };
    const keyHash = loginIdentityKey(id);

    const probeFirst = new FaultStore();
    await saveIssuerRecord(probeFirst, keyHash, makeRecord("https://issuer-a.example", "first", true));
    const firstSteps = probeFirst.ops;

    for (const persistBeforeThrow of [false, true]) {
      for (let step = 1; step <= firstSteps; step++) {
        const store = new FaultStore();
        store.failAt = step;
        store.persistBeforeThrow = persistBeforeThrow;
        await catchError(saveIssuerRecord(store, keyHash, makeRecord("https://issuer-a.example", "first", true)));
        store.failAt = null;
        await logoutOfServer({ identity: id, fetch: localFetch, keychain: store, stateDir });
        expect(store.data.size).toBe(0);
      }
    }

    const baseStore = new FaultStore();
    const oldRec = makeRecord("https://issuer-a.example", "old", true);
    await saveIssuerRecord(baseStore, keyHash, oldRec);
    const seed = [...baseStore.data.entries()];

    const probeRenew = new FaultStore(seed);
    await saveIssuerRecord(probeRenew, keyHash, makeRecord("https://issuer-a.example", "new", true));
    const renewSteps = probeRenew.ops;

    for (let step = 1; step <= renewSteps; step++) {
      const store = new FaultStore(seed);
      store.failAt = step;
      await catchError(saveIssuerRecord(store, keyHash, makeRecord("https://issuer-a.example", "new", true)));
      store.failAt = null;
      const current = await readCurrentLogin(store, keyHash);
      expect(current).toBeDefined();
      expect([oldRec.tokens!.access_token, makeRecord("https://issuer-a.example", "new", true).tokens!.access_token]).toContain(
        current!.issuerRecord.tokens!.access_token,
      );
      await logoutOfServer({ identity: id, fetch: localFetch, keychain: store, stateDir });
      expect(store.data.size).toBe(0);
    }

    const probeSwitch = new FaultStore(seed);
    await saveIssuerRecord(probeSwitch, keyHash, makeRecord("https://issuer-b.example", "switch", true));
    const switchSteps = probeSwitch.ops;

    for (const persistBeforeThrow of [false, true]) {
      for (let step = 1; step <= switchSteps; step++) {
        const store = new FaultStore(seed);
        store.failAt = step;
        store.persistBeforeThrow = persistBeforeThrow;
        await catchError(saveIssuerRecord(store, keyHash, makeRecord("https://issuer-b.example", "switch", true)));
        store.failAt = null;
        await logoutOfServer({ identity: id, fetch: localFetch, keychain: store, stateDir });
        expect(store.data.size).toBe(0);
      }
    }

    const probeLogout = new FaultStore(seed);
    await logoutOfServer({ identity: id, fetch: localFetch, keychain: probeLogout, stateDir });
    const logoutSteps = probeLogout.ops;
    for (let step = 1; step <= logoutSteps; step++) {
      const store = new FaultStore(seed);
      store.failAt = step;
      await catchError(logoutOfServer({ identity: id, fetch: localFetch, keychain: store, stateDir }));
      store.failAt = null;
      await logoutOfServer({ identity: id, fetch: localFetch, keychain: store, stateDir });
      expect(store.data.size).toBe(0);
    }
  });

  test("evicting past 16 issuers deletes the dropped entry so logout empties the store", async () => {
    const stateDir = makeStateDir();
    const id: LoginIdentity = { server: "api", address: "https://mcp.example.com/api", layer: "user" };
    const keyHash = loginIdentityKey(id);
    const keychain = new MemoryKeychain();

    for (let i = 0; i < 17; i++) {
      await saveIssuerRecord(keychain, keyHash, makeRecord(`https://issuer-${i}.example`, `i${i}`));
    }
    expect(await readEntry(keychain, issuerEntryName(keyHash, issuerKeyHash("https://issuer-0.example")))).toBeUndefined();

    await logoutOfServer({ identity: id, fetch: localFetch, keychain, stateDir });
    expect(keychain.data.size).toBe(0);
  });

  test("overwriting a stale pending generation cleans its pieces first so deleteEntry empties the store", async () => {
    const store = new FaultStore();
    const g1 = "1111111111111111";
    store.data.set("mcp:x:next", JSON.stringify({ g: g1, n: 2 }));
    store.data.set(`mcp:x:p:${g1}:0`, '{"part":0}');
    store.data.set(`mcp:x:p:${g1}:1`, '{"part":1}');

    const origSet = store.set.bind(store);
    let sets = 0;
    store.set = async (name, value) => {
      sets += 1;
      await origSet(name, value);
      if (sets === 2) throw new Error("mid-write crash");
    };
    expect(await catchError(writeEntry(store, "mcp:x", { secret: "new-value-1234567890" }))).toBeDefined();
    store.set = origSet;

    await deleteEntry(store, "mcp:x");
    expect(store.data.size).toBe(0);
  });
});

describe("early renewal lead time", () => {
  test("scales lead time to 20% for short-lived tokens, deduplicates concurrent renewals, and reads old records", async () => {
    const stateDir = makeStateDir();
    let clock = 1_000_000;
    let refreshes = 0;

    const auth = await listenLocal(async (req, res) => {
      if (req.url === "/.well-known/oauth-authorization-server") {
        sendJson(res, 200, {
          issuer: auth.url,
          authorization_endpoint: `${auth.url}/authorize`,
          token_endpoint: `${auth.url}/token`,
          registration_endpoint: `${auth.url}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          authorization_response_iss_parameter_supported: true,
        });
        return;
      }
      if (req.url === "/register") {
        const parsed = JSON.parse(await readBody(req)) as Record<string, unknown>;
        sendJson(res, 201, {
          client_id: "cli-short-123456",
          redirect_uris: parsed["redirect_uris"],
          grant_types: parsed["grant_types"],
          response_types: parsed["response_types"],
          token_endpoint_auth_method: "none",
        });
        return;
      }
      if (req.url === "/token") {
        const params = new URLSearchParams(await readBody(req));
        if (params.get("grant_type") === "refresh_token") {
          refreshes += 1;
          await new Promise((r) => setTimeout(r, 25));
        }
        sendJson(res, 200, {
          access_token: fakeVal("acc", `s${refreshes}`),
          refresh_token: fakeVal("ref", `s${refreshes}`),
          token_type: "Bearer",
          expires_in: 30,
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const mcp = await listenLocal((req, res) => {
      if (req.url === "/.well-known/oauth-protected-resource") {
        sendJson(res, 200, { resource: mcp.url, authorization_servers: [auth.url] });
        return;
      }
      sendJson(res, 401, { error: "unauthorized" });
    });

    const keychain = new MemoryKeychain();
    const id: LoginIdentity = { server: "api", address: mcp.url, layer: "user" };
    await loginToServer({
      identity: id,
      fetch: localFetch,
      keychain,
      stateDir,
      now: () => clock,
      confirm: async () => true,
      open: (url) => driveCallback(url, fakeVal("code", "short"), auth.url),
    });

    const wrap = (): KeychainStore => ({
      get: (n) => keychain.get(n),
      set: (n, v) => keychain.set(n, v),
      delete: (n) => keychain.delete(n),
    });
    const q1 = createQuietLogin({ identity: id, fetch: localFetch, keychain: wrap(), stateDir, now: () => clock });
    const q2 = createQuietLogin({ identity: id, fetch: localFetch, keychain: wrap(), stateDir, now: () => clock });

    expect(await q1.access()).toBe(fakeVal("acc", "s0"));
    expect(await q2.access()).toBe(fakeVal("acc", "s0"));
    expect(refreshes).toBe(0);

    await Promise.all([q1.renew(), q2.renew()]);
    expect(refreshes).toBe(1);
    expect(await q1.access()).toBe(fakeVal("acc", "s1"));
    expect(await q2.access()).toBe(fakeVal("acc", "s1"));

    clock += 24_000;
    expect(await q1.access()).toBe(fakeVal("acc", "s2"));
    expect(refreshes).toBe(2);

    const keyHash = loginIdentityKey(id);
    const entryName = issuerEntryName(keyHash, issuerKeyHash(auth.url));
    const stored = await readEntry<LoginIssuerRecord>(keychain, entryName);
    const legacy: LoginIssuerRecord = {
      v: 1,
      issuer: stored!.issuer,
      client: stored!.client,
      tokens: {
        access_token: fakeVal("acc", "legacy"),
        refresh_token: fakeVal("ref", "legacy"),
        token_type: "Bearer",
      },
      expiresAt: clock + 50_000,
    };
    await writeEntry(keychain, entryName, legacy);
    const qLegacy = createQuietLogin({ identity: id, fetch: localFetch, keychain: wrap(), stateDir, now: () => clock });
    expect(await qLegacy.access()).toBe(fakeVal("acc", "s3"));
    expect(refreshes).toBe(3);
  });
});

describe("bounded login response bodies", () => {
  test("wrapSecretFetch keeps many tiny chunks in one buffer and returns their exact bytes", async () => {
    const total = 80_000;
    let sent = 0;
    let baseline = 0;
    let retainedDelta = 0;
    const baseFetch: CheckedFetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= total) {
              controller.close();
              return;
            }
            if (sent === total - 1) {
              Bun.gc(true);
              retainedDelta = process.memoryUsage().heapUsed - baseline;
            }
            sent += 1;
            controller.enqueue(new Uint8Array([0x61]));
          },
        }),
        { status: 200, headers: { "content-type": "text/plain" } },
      );
    Bun.gc(true);
    baseline = process.memoryUsage().heapUsed;
    const wrapped = wrapSecretFetch(baseFetch, { allowLoopback: true });
    const response = await wrapped("https://auth.example/data");
    const text = await response.text();
    expect(text.length).toBe(total);
    expect(retainedDelta).toBeLessThan(4 * 1024 * 1024);
  });

  test("wrapSecretFetch accepts a body at the 1 MB limit and refuses one byte more", async () => {
    const limit = 1024 * 1024;
    const makeBase = (size: number): CheckedFetch => async () => {
      let left = size;
      const chunk = new Uint8Array(64 * 1024).fill(0x61);
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (left <= 0) {
              controller.close();
              return;
            }
            const n = Math.min(left, chunk.byteLength);
            left -= n;
            controller.enqueue(chunk.subarray(0, n));
          },
        }),
        { status: 200 },
      );
    };
    const ok = await wrapSecretFetch(makeBase(limit), { allowLoopback: true })("https://auth.example/ok");
    expect((await ok.arrayBuffer()).byteLength).toBe(limit);
    const tooBig = await catchError(
      wrapSecretFetch(makeBase(limit + 1), { allowLoopback: true })("https://auth.example/big"),
    );
    expect(tooBig?.message).toContain("too much data");
  });
});
