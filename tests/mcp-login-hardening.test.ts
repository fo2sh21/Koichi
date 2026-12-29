import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scrubSecretValuesOnlyWithFlag } from "../src/core/scrub.ts";
import type { CheckedFetch, KeychainStore } from "../src/mcp/link.ts";
import {
  assertResourceMatchesServer,
  createQuietLogin,
  issuerEntryName,
  issuerKeyHash,
  keyEntryName,
  loginIdentityKey,
  loginState,
  loginToServer,
  logoutOfServer,
  readEntry,
  wrapSecretFetch,
  writeEntry,
  type LoginIdentity,
  type LoginIssuerRecord,
} from "../src/mcp/login/index.ts";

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

describe("same-origin login endpoints", () => {
  test("refuses cross-origin token, registration, and revocation endpoints before sending anything", async () => {
    const stateDir = makeStateDir();
    const evilHits: string[] = [];
    const evil = await listenLocal((req, res) => {
      evilHits.push(req.url ?? "");
      res.writeHead(200);
      res.end();
    });

    for (const field of ["token_endpoint", "registration_endpoint", "revocation_endpoint"] as const) {
      const auth = await listenLocal((req, res) => {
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
        evilHits.push(`auth:${req.url ?? ""}`);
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
          open: async () => {
            throw new Error("should not open browser");
          },
        }),
      );
      expect(err?.message).toContain("Login refused: the login service");
      expect(err?.message).toContain(new URL(auth.url).host);
      expect(err?.message).toContain(new URL(evil.url).host);
      expect(evilHits).toEqual([]);
    }
  });

  test("renewal refuses cross-origin revocation_endpoint and logout never contacts a stored cross-origin endpoint", async () => {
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
    expect(renewErr?.message).toContain("sends logins to another host");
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
