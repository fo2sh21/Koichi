import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { KeychainStore } from "../src/mcp/link.ts";

export class MemoryKeychain implements KeychainStore {
  readonly data = new Map<string, string>();
  async get(name: string): Promise<string | null> {
    return this.data.get(name) ?? null;
  }
  async set(name: string, value: string): Promise<void> {
    if (Buffer.byteLength(value, "utf8") > 2_560) throw new Error("entry exceeds Windows limit");
    this.data.set(name, value);
  }
  async delete(name: string): Promise<boolean> {
    return this.data.delete(name);
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(Buffer.byteLength(text)),
    ...headers,
  });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

export interface FakeHttpMcpOptions {
  authEndpointOverride?: string;
  accessValue?: string;
  skipAuth?: boolean;
  redirectCallTo?: string;
}

export interface FakeHttpMcp {
  mcpUrl: string;
  authUrl: string;
  issuedAccess: string[];
  issuedRefresh: string[];
  counts: { register: number; token: number; refresh: number; revoke: number };
  mcpRequests: number;
  revoked: string[];
  driveBrowser(url: URL): Promise<void>;
  close(): Promise<void>;
}

const ACCESS_PREFIX = ["Fake", "Access", "Value", "9876543210"].join("-");
const REFRESH_PREFIX = ["Fake", "Refresh", "Value", "1234567890"].join("-");

export async function startFakeHttpMcp(opts: FakeHttpMcpOptions = {}): Promise<FakeHttpMcp> {
  const counts = { register: 0, token: 0, refresh: 0, revoke: 0 };
  const issuedAccess: string[] = [];
  const issuedRefresh: string[] = [];
  const revoked: string[] = [];
  const validAccess = new Set<string>();
  const registered = new Map<string, string[]>();
  const codes = new Map<string, { redirectUri: string; clientId: string }>();
  let authUrl = "";
  let mcpUrl = "";
  let mcpRequests = 0;
  const servers: Server[] = [];

  const authServer = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", authUrl);
    if (u.pathname === "/.well-known/oauth-authorization-server") {
      sendJson(res, 200, {
        issuer: authUrl,
        authorization_endpoint: opts.authEndpointOverride ?? `${authUrl}/authorize`,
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
      counts.register += 1;
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      const clientId = `client-${counts.register}-value`;
      const uris = Array.isArray(body["redirect_uris"]) ? (body["redirect_uris"] as string[]) : [];
      registered.set(clientId, uris);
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
      const params = new URLSearchParams(await readBody(req));
      const grant = params.get("grant_type");
      if (grant === "authorization_code") {
        counts.token += 1;
        const code = params.get("code") ?? "";
        const redirectUri = params.get("redirect_uri") ?? "";
        const clientId = params.get("client_id") ?? "";
        const stored = codes.get(code);
        if (!stored || stored.redirectUri !== redirectUri || stored.clientId !== clientId) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "bad code" });
          return;
        }
        codes.delete(code);
        const access = opts.accessValue ?? `${ACCESS_PREFIX}-${counts.token}`;
        const refresh = `${REFRESH_PREFIX}-${counts.token}`;
        issuedAccess.push(access);
        issuedRefresh.push(refresh);
        validAccess.add(access);
        sendJson(res, 200, { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600 });
        return;
      }
      if (grant === "refresh_token") {
        counts.refresh += 1;
        const access = `${ACCESS_PREFIX}-r${counts.refresh}`;
        const refresh = `${REFRESH_PREFIX}-r${counts.refresh}`;
        issuedAccess.push(access);
        issuedRefresh.push(refresh);
        validAccess.add(access);
        sendJson(res, 200, { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600 });
        return;
      }
      sendJson(res, 400, { error: "unsupported_grant_type" });
      return;
    }
    if (u.pathname === "/revoke" && req.method === "POST") {
      counts.revoke += 1;
      const params = new URLSearchParams(await readBody(req));
      const value = params.get("token");
      if (value) {
        revoked.push(value);
        validAccess.delete(value);
      }
      res.writeHead(200);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const mcpServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      mcpRequests += 1;
      const u = new URL(req.url ?? "/", mcpUrl);
      if (u.pathname === "/.well-known/oauth-protected-resource" || u.pathname === "/.well-known/oauth-protected-resource/mcp") {
        sendJson(res, 200, { resource: mcpUrl, authorization_servers: [authUrl] });
        return;
      }
      const auth = req.headers.authorization ?? "";
      const value = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!opts.skipAuth && !validAccess.has(value)) {
        res.writeHead(401, { "Content-Type": "application/json", "WWW-Authenticate": "Bearer" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (req.method === "GET") {
        res.writeHead(405);
        res.end();
        return;
      }
      if (req.method === "DELETE") {
        res.writeHead(204);
        res.end();
        return;
      }
      let rpc: Record<string, unknown> | undefined;
      try {
        rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {}
      const id = rpc?.["id"];
      const method = rpc?.["method"];
      if (id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      const session = { "mcp-session-id": "fake-session" };
      if (method === "server/discover") {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            _meta: { "io.modelcontextprotocol/serverInfo": { name: "api", version: "1.0" } },
            resultType: "complete",
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {}, resources: {} },
            instructions: "Fake server guide.",
          },
        }, session);
        return;
      }
      if (method === "initialize") {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "api", version: "1.0" } },
        }, session);
        return;
      }
      if (method === "tools/list") {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            _meta: {},
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "private",
            tools: [
              {
                name: "ping",
                description: "Ping the server.",
                inputSchema: { type: "object", properties: { msg: { type: "string" } } },
              },
            ],
          },
        }, session);
        return;
      }
      if (method === "resources/list") {
        sendJson(res, 200, { jsonrpc: "2.0", id, result: { _meta: {}, resultType: "complete", ttlMs: 0, cacheScope: "private", resources: [] } }, session);
        return;
      }
      if (method === "resources/templates/list") {
        sendJson(res, 200, { jsonrpc: "2.0", id, result: { _meta: {}, resultType: "complete", ttlMs: 0, cacheScope: "private", resourceTemplates: [] } }, session);
        return;
      }
      if (method === "tools/call") {
        if (opts.redirectCallTo) {
          res.writeHead(307, { location: opts.redirectCallTo });
          res.end();
          return;
        }
        const params = rpc?.["params"] as { arguments?: { msg?: string } } | undefined;
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: { _meta: {}, resultType: "complete", content: [{ type: "text", text: `pong:${params?.arguments?.msg ?? ""}` }] },
        }, session);
        return;
      }
      sendJson(res, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }, session);
    });
  });

  const listen = (s: Server) =>
    new Promise<number>((resolve) => {
      servers.push(s);
      s.listen(0, "127.0.0.1", () => resolve((s.address() as AddressInfo).port));
    });
  const [authPort, mcpPort] = await Promise.all([listen(authServer), listen(mcpServer)]);
  authUrl = `http://127.0.0.1:${authPort}`;
  mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`;

  const driveBrowser = async (url: URL) => {
    const redirectUri = url.searchParams.get("redirect_uri")!;
    const clientId = url.searchParams.get("client_id")!;
    const allowed = registered.get(clientId) ?? [];
    if (!allowed.includes(redirectUri)) throw new Error("redirect_uri mismatch");
    const state = url.searchParams.get("state")!;
    const code = `code-${Date.now()}-value-123456`;
    codes.set(code, { redirectUri, clientId });
    const back = new URL(redirectUri);
    back.searchParams.set("code", code);
    back.searchParams.set("state", state);
    back.searchParams.set("iss", authUrl);
    await fetch(back);
  };

  return {
    mcpUrl,
    authUrl,
    issuedAccess,
    issuedRefresh,
    counts,
    get mcpRequests() {
      return mcpRequests;
    },
    revoked,
    driveBrowser,
    close: async () => {
      await Promise.all(
        servers.map(
          (s) =>
            new Promise<void>((resolve) => {
              s.closeAllConnections?.();
              s.close(() => resolve());
            }),
        ),
      );
    },
  };
}
