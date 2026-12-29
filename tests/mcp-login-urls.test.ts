import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasSecretValue } from "../src/core/scrub.ts";
import type { CheckedFetch } from "../src/mcp/link.ts";
import {
  assertResourceMatchesServer,
  assertSafeLoginUrl,
  assertUsableLoginValues,
  createQuietLogin,
  loginToServer,
  type LoginIdentity,
} from "../src/mcp/login/index.ts";
import { registerSecretFieldsFromText } from "../src/mcp/login/urls.ts";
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

const val = (prefix: string, tag: string) => [prefix, "fix6", tag, "1234567890"].join("-");

const localFetch: CheckedFetch = (url, init) => {
  const headers = new Headers(init?.headers);
  headers.set("connection", "close");
  return fetch(url, { ...init, headers, redirect: "manual" });
};

function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "koichi-login-fix6-urls-"));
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

async function driveCallback(authUrl: URL, code: string): Promise<void> {
  const back = new URL(authUrl.searchParams.get("redirect_uri")!);
  back.searchParams.set("code", code);
  back.searchParams.set("state", authUrl.searchParams.get("state")!);
  await fetch(back);
}

async function catchErr(promise: Promise<unknown>): Promise<Error | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

function errorOf(fn: () => unknown): Error | undefined {
  try {
    fn();
    return undefined;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

describe("login values", () => {
  test("refuses access and refresh values with whitespace or control characters at login and renewal", async () => {
    const goodAccess = ["Abc", "1234567890", "-._~+/="].join("");
    const goodRefresh = ["Ref", "1234567890", "-._~+/="].join("");
    expect(() =>
      assertUsableLoginValues({ access_token: goodAccess, refresh_token: goodRefresh, token_type: "Bearer" }),
    ).not.toThrow();

    const badValues = [
      ["acc", "crlf", "1234567890", "\r\nX-Injected: evil"].join("-"),
      ["acc", "space", "1234567890", "extra"].join(" "),
      ["acc", "nul", "1234567890", "\u0000tail"].join(""),
      ["acc", "tab", "1234567890", "\tbel"].join(""),
      ["acc", "del", "1234567890", "\u007f"].join(""),
      ["acc", "nbsp", "1234567890", "\u00a0end"].join(""),
    ];
    for (const bad of badValues) {
      for (const tokens of [
        { access_token: bad, token_type: "Bearer" },
        { access_token: goodAccess, refresh_token: bad, token_type: "Bearer" },
      ]) {
        const err = await catchErr(Promise.resolve().then(() => assertUsableLoginValues(tokens)));
        expect(err?.message).toBe("the login server sent an unusable token");
        expect(err?.message).not.toContain(bad);
      }
    }

    const stateDir = makeStateDir();
    let issueBad: "" | "access" | "refresh" = "";
    let renewBad: "" | "access" | "refresh" = "";
    let refreshRounds = 0;
    const renewedAccess: string[] = [];
    let authUrl = "";
    const auth = await listen(async (req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const body = await readBody(req);
      if (path === "/.well-known/oauth-authorization-server") {
        sendJson(res, 200, {
          issuer: authUrl,
          authorization_endpoint: `${authUrl}/authorize`,
          token_endpoint: `${authUrl}/token`,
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
          client_id: "client-values-123456",
          redirect_uris: parsed["redirect_uris"],
          grant_types: parsed["grant_types"],
          response_types: parsed["response_types"],
          token_endpoint_auth_method: "none",
        });
        return;
      }
      if (path === "/token") {
        const params = new URLSearchParams(body);
        if (params.get("grant_type") === "authorization_code") {
          const access = issueBad === "access" ? badValues[0]! : goodAccess;
          const refresh = issueBad === "refresh" ? badValues[1]! : goodRefresh;
          sendJson(res, 200, { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600 });
          return;
        }
        refreshRounds += 1;
        const access = renewBad === "access" ? badValues[0]! : val("acc", `r${refreshRounds}`);
        const refresh = renewBad === "refresh" ? badValues[1]! : val("ref", `r${refreshRounds}`);
        if (renewBad === "") renewedAccess.push(access);
        sendJson(res, 200, { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600 });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    authUrl = auth.url;
    const mcp = await listen((req, res) => {
      if (req.url?.startsWith("/.well-known/oauth-protected-resource")) {
        const host = req.headers.host ?? "";
        sendJson(res, 200, { resource: `http://${host}/mcp`, authorization_servers: [authUrl] });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const id: LoginIdentity = { server: "api", address: `${mcp.url}/mcp`, layer: "user" };
    const keychain = new MemoryKeychain();
    const login = () =>
      loginToServer({
        identity: id,
        fetch: localFetch,
        keychain,
        stateDir,
        confirm: async () => true,
        open: (url) => driveCallback(url, val("code", "1")),
      });

    for (const kind of ["access", "refresh"] as const) {
      issueBad = kind;
      const err = await catchErr(login());
      expect(err?.message).toBe("the login server sent an unusable token");
      expect(err?.message).not.toContain(kind === "access" ? badValues[0]! : badValues[1]!);
      expect(keychain.data.size).toBe(0);
    }

    issueBad = "";
    await login();
    expect(keychain.data.size).toBeGreaterThan(0);
    const quiet = createQuietLogin({ identity: id, fetch: localFetch, keychain, stateDir });
    expect(await quiet.access()).toBe(goodAccess);

    for (const kind of ["access", "refresh"] as const) {
      renewBad = kind;
      const err = await catchErr(quiet.renew());
      expect(err?.message).toBe("the login server sent an unusable token");
      expect(err?.message).not.toContain(kind === "access" ? badValues[0]! : badValues[1]!);
      expect(await quiet.access()).toBe(goodAccess);
    }

    renewBad = "";
    await quiet.renew();
    expect(await quiet.access()).toBe(renewedAccess.at(-1)!);
    expect(renewedAccess).toHaveLength(1);
  });

  test("learns secret fields from BOM-prefixed, nested, array, and whitespace-prefixed bodies", () => {
    const bom = ["acc", "BOM", "998877665544"].join("_");
    registerSecretFieldsFromText(`\uFEFF${JSON.stringify({ access_token: bom })}`);
    expect(hasSecretValue(bom)).toBe(true);

    const nestedSecret = ["cs", "NESTED", "998877665544"].join("_");
    registerSecretFieldsFromText(JSON.stringify({ error: "bad", detail: { client_secret: nestedSecret } }));
    expect(hasSecretValue(nestedSecret)).toBe(true);

    const arraySecret = ["rt", "ARRAY", "998877665544"].join("_");
    registerSecretFieldsFromText(JSON.stringify({ items: [{ info: { refresh_token: arraySecret } }] }));
    expect(hasSecretValue(arraySecret)).toBe(true);

    const formSecret = ["acc", "FORM", "998877665544"].join("_");
    registerSecretFieldsFromText(`\n  \uFEFFaccess_token=${formSecret}&token_type=bearer`);
    expect(hasSecretValue(formSecret)).toBe(true);
  });

  test("stops walking nested secret fields at the depth and count limits", () => {
    const deepSecret = ["acc", "DEEP", "998877665544"].join("_");
    let deepNode: unknown = { access_token: deepSecret };
    for (let i = 0; i < 20; i++) deepNode = { wrap: deepNode };
    registerSecretFieldsFromText(JSON.stringify(deepNode));
    expect(hasSecretValue(deepSecret)).toBe(false);

    const lateSecret = ["acc", "LATE", "998877665544"].join("_");
    const wide: Record<string, unknown> = {};
    for (let i = 0; i < 600; i++) wide[`k${i}`] = i;
    wide["nested"] = { access_token: lateSecret };
    registerSecretFieldsFromText(JSON.stringify(wide));
    expect(hasSecretValue(lateSecret)).toBe(false);
  });

  test("refuses an at sign in the authority while allowing one in the path", () => {
    const anyPathServer = new URL("https://mcp.example.com/");
    for (const bad of [
      "https://@mcp.example.com/api",
      "https://:@mcp.example.com/api",
      "https://user:pass@mcp.example.com/api",
      "https://user@mcp.example.com/api",
      " \thttps://@mcp.example.com/api",
    ]) {
      const err = errorOf(() => assertResourceMatchesServer(anyPathServer, bad));
      expect(err?.message).toContain("unsupported server address");
    }
    const atPathServer = new URL("https://mcp.example.com/api/@team/v1");
    expect(assertResourceMatchesServer(atPathServer, "https://mcp.example.com/api/@team").href).toBe(
      "https://mcp.example.com/api/@team",
    );
    const serverUrl = new URL("https://mcp.example.com/api");
    expect(assertResourceMatchesServer(serverUrl, "https://mcp.example.com/api?user=a@b").href).toBe(
      "https://mcp.example.com/api?user=a@b",
    );

    expect(assertSafeLoginUrl("https://example.com/login/@team", "The login page address", false).href).toBe(
      "https://example.com/login/@team",
    );
    for (const bad of ["https://@example.com/login", "https://:@example.com/login"]) {
      const err = errorOf(() => assertSafeLoginUrl(bad, "The login page address", false));
      expect(err?.message).toContain("must not contain a user name or password");
    }
  });
});
