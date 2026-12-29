import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import http from "node:http";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMcpClient, terminateMcpClient } from "../src/mcp/client.ts";
import { HttpLink, McpNotSentError } from "../src/mcp/http-link.ts";
import { MAX_NOTIFICATIONS_PER_CALL, NotificationLimiter, SseEventFramer, wrapSseResponse } from "../src/mcp/http-streams.ts";
import { McpNeedsLogin, type CheckedFetch, type McpLogin } from "../src/mcp/link.ts";
import { McpConnectionLost, McpServerError, type McpProtocol } from "../src/mcp/types.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { outsideItem, type OutsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

setDefaultTimeout(20_000);

const closers: Array<() => Promise<void>> = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function failure(promise: Promise<unknown>): Promise<Error | undefined> {
  return promise.then(
    () => undefined,
    (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
  );
}

function makeTempLauncher() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mcp-http-")));
  dirs.push(dir);
  const approvals = new OutsideApprovals(dir);
  const launcher = new OutsideLauncher({ stateDir: dir, approvals, recheckMs: 50 });
  closers.push(() => launcher.close());
  return { dir, approvals, launcher };
}

function httpItem(
  url: string,
  opts: { name?: string; headers?: Record<string, string> } = {},
): OutsideItem {
  return outsideItem(
    "mcp-server",
    opts.name ?? "remote",
    { url, ...(opts.headers ? { headers: opts.headers } : {}) },
    { layer: "user", definedIn: "config.json" },
  );
}

function fakeCheckedFetch(wrap?: (url: string | URL, init?: RequestInit) => Promise<Response> | undefined): CheckedFetch {
  return async (url, init) => {
    const overridden = wrap ? await wrap(url, init) : undefined;
    if (overridden) return overridden;
    return globalThis.fetch(url, { ...init, redirect: "manual" });
  };
}

interface RecordedReq {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  rpc?: Record<string, unknown>;
}

async function startServer(
  handler: (req: RecordedReq, res: http.ServerResponse, rawReq: http.IncomingMessage) => void | Promise<void>,
): Promise<{
  url: string;
  origin: string;
  requests: RecordedReq[];
  openSockets: () => number;
  close: () => Promise<void>;
}> {
  const requests: RecordedReq[] = [];
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      let rpc: Record<string, unknown> | undefined;
      try {
        if (body) rpc = JSON.parse(body) as Record<string, unknown>;
      } catch {}
      const rec: RecordedReq = { method: req.method ?? "GET", url: req.url ?? "/", headers: req.headers, body, rpc };
      requests.push(rec);
      void Promise.resolve(handler(rec, res, req)).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;
  const close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  closers.push(close);
  return { url: `${origin}/mcp`, origin, requests, openSockets: () => sockets.size, close };
}

function sendJson(res: http.ServerResponse, id: unknown, result: unknown, status = 200, headers?: Record<string, string>) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
}

function sendSse(res: http.ServerResponse, events: string[], headers?: Record<string, string>) {
  res.writeHead(200, { "content-type": "text/event-stream", ...headers });
  for (const ev of events) res.write(ev);
  res.end();
}

function standardReply(req: RecordedReq, res: http.ServerResponse, opts: { era?: "modern" | "legacy"; sessionId?: string; sse?: boolean } = {}): boolean {
  const era = opts.era ?? "modern";
  const msg = req.rpc;
  if (!msg) return false;
  const sessionHeaders = opts.sessionId ? { "mcp-session-id": opts.sessionId } : undefined;
  const method = msg["method"];
  if (method === "server/discover") {
    if (era === "legacy") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg["id"], error: { code: -32601, message: "Method not found" } }));
      return true;
    }
    sendJson(res, msg["id"], {
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "remote", version: "1.0" } },
      resultType: "complete",
      supportedVersions: ["2026-07-28"],
      capabilities: { tools: {}, resources: {} },
      instructions: "Remote guide",
    }, 200, sessionHeaders);
    return true;
  }
  if (method === "initialize") {
    sendJson(res, msg["id"], {
      protocolVersion: "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "remote", version: "1.0" },
    }, 200, sessionHeaders);
    return true;
  }
  if (method === "notifications/initialized") {
    res.writeHead(202);
    res.end();
    return true;
  }
  if (method === "tools/list") {
    const result = era === "modern"
      ? { _meta: {}, resultType: "complete", ttlMs: 0, cacheScope: "private", tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: { msg: { type: "string" } } } }] }
      : { tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: { msg: { type: "string" } } } }] };
    if (opts.sse) sendSse(res, [`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg["id"], result })}\n\n`], sessionHeaders);
    else sendJson(res, msg["id"], result, 200, sessionHeaders);
    return true;
  }
  if (method === "resources/list") {
    const result = era === "modern" ? { _meta: {}, resultType: "complete", ttlMs: 0, cacheScope: "private", resources: [] } : { resources: [] };
    sendJson(res, msg["id"], result, 200, sessionHeaders);
    return true;
  }
  if (method === "resources/templates/list") {
    const result = era === "modern" ? { _meta: {}, resultType: "complete", ttlMs: 0, cacheScope: "private", resourceTemplates: [] } : { resourceTemplates: [] };
    sendJson(res, msg["id"], result, 200, sessionHeaders);
    return true;
  }
  if (method === "tools/call") {
    const params = msg["params"] as { arguments?: { msg?: string } } | undefined;
    const text = `pong:${params?.arguments?.msg ?? ""}`;
    const result = era === "modern"
      ? { _meta: {}, resultType: "complete", content: [{ type: "text", text }] }
      : { content: [{ type: "text", text }] };
    if (opts.sse) sendSse(res, [`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg["id"], result })}\n\n`], sessionHeaders);
    else sendJson(res, msg["id"], result, 200, sessionHeaders);
    return true;
  }
  return false;
}

function fakeKey(label: string): string {
  return ["fake", "-", label, "-", "12345678"].join("");
}

async function openHttp(
  url: string,
  opts: {
    headers?: Record<string, string>;
    fetchFor?: (item: OutsideItem) => CheckedFetch;
    login?: McpLogin;
    env?: Record<string, string>;
    protocolHint?: McpProtocol;
    limits?: Parameters<typeof openMcpClient>[0]["limits"];
  } = {},
) {
  const { dir, launcher } = makeTempLauncher();
  const item = httpItem(url, { headers: opts.headers });
  return openMcpClient({
    launcher,
    item,
    sessionId: "s1",
    projectRoot: dir,
    protocolHint: opts.protocolHint,
    limits: opts.limits,
    fetchFor: opts.fetchFor ?? (() => fakeCheckedFetch()),
    ...(opts.login ? { loginFor: () => opts.login } : {}),
    ...(opts.env ? { env: opts.env } : {}),
  });
}

describe("HttpLink basics: JSON, SSE, legacy, templates, and fetchFor guard", () => {
  test("lists and calls over JSON (2026-07-28) and SSE (legacy)", async () => {
    const modern = await startServer((req, res) => {
      if (req.method === "GET") {
        res.writeHead(405);
        res.end();
        return;
      }
      standardReply(req, res, { era: "modern", sessionId: "sess-1" });
    });
    const c1 = await openHttp(modern.url);
    expect(c1.protocol).toBe("2026-07-28");
    const list1 = await c1.list();
    expect(list1.tools.map((t) => t.name)).toEqual(["ping"]);
    expect(list1.guide).toBe("Remote guide");
    const r1 = await c1.call("ping", { msg: "json" });
    expect(r1).toEqual({ text: "pong:json", isError: false });
    await c1.close();

    const legacy = await startServer((req, res) => {
      if (req.method === "GET") {
        res.writeHead(405);
        res.end();
        return;
      }
      standardReply(req, res, { era: "legacy", sse: true, sessionId: "sess-2" });
    });
    const c2 = await openHttp(legacy.url);
    expect(c2.protocol).toBe("legacy");
    const list2 = await c2.list();
    expect(list2.tools.map((t) => t.name)).toEqual(["ping"]);
    const r2 = await c2.call("ping", { msg: "sse" });
    expect(r2).toEqual({ text: "pong:sse", isError: false });
    await c2.close();
  });

  test("releases the body of a 202 notification response and completes the handshake", async () => {
    let notifications = 0;
    let bodyBytesSent = 0;
    const srv = await startServer((req, res) => {
      if (req.method === "GET") {
        res.writeHead(405);
        res.end();
        return;
      }
      if (req.rpc?.["method"] === "notifications/initialized") {
        notifications += 1;
        res.writeHead(202, { "content-type": "text/plain", "transfer-encoding": "chunked" });
        res.flushHeaders();
        const timer = setInterval(() => {
          if (res.destroyed) return;
          const chunk = "x".repeat(64 * 1024);
          bodyBytesSent += chunk.length;
          res.write(chunk);
        }, 20);
        res.on("close", () => clearInterval(timer));
        return;
      }
      standardReply(req, res, { era: "legacy" });
    });
    const start = Date.now();
    const c = await openHttp(srv.url, { limits: { handshakeTimeoutMs: 1_500, probeTimeoutMs: 1_000 } });
    const elapsed = Date.now() - start;
    expect(notifications).toBe(1);
    expect(elapsed).toBeLessThan(1_000);
    expect(bodyBytesSent).toBeLessThan(512 * 1024);
    const out = await c.call("ping", { msg: "after-202" });
    expect(out.text).toBe("pong:after-202");
    await c.close();
  });

  test("refuses http item when fetchFor is missing", async () => {
    const srv = await startServer((req, res) => {
      standardReply(req, res);
    });
    const { dir, launcher } = makeTempLauncher();
    const err = await failure(
      openMcpClient({ launcher, item: httpItem(srv.url), sessionId: "s1", projectRoot: dir }),
    );
    expect(err).toBeInstanceOf(McpServerError);
    expect(err?.message).toMatch(/safe fetcher/i);
    expect(srv.requests.length).toBe(0);
  });

  test("fills header templates and refuses missing variable by name", async () => {
    const val = fakeKey("hdr");
    const srv = await startServer((req, res) => {
      standardReply(req, res);
    });
    const c = await openHttp(srv.url, { headers: { "X-Api-Key": "${MY_MCP_KEY}" }, env: { MY_MCP_KEY: val } });
    await c.call("ping", { msg: "ok" });
    expect(srv.requests[0]?.headers["x-api-key"]).toBe(val);
    await c.close();

    const err = await failure(openHttp(srv.url, { headers: { "X-Api-Key": "${MISSING_VAR_XYZ}" }, env: {} }));
    expect(err).toBeInstanceOf(McpServerError);
    expect(err?.message).toContain("MISSING_VAR_XYZ");
  });
});

describe("single-send guarantees, cut streams, 500, and 404 session expiry", () => {
  test("stream cut mid-call ends at once as McpConnectionLost with exactly one POST", async () => {
    const srv = await startServer((req, res) => {
      if (req.rpc?.["method"] === "tools/call") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`: starting\n\n`);
        setTimeout(() => res.socket?.destroy(), 30);
        return;
      }
      standardReply(req, res);
    });
    const c = await openHttp(srv.url, { limits: { noNewsTimeoutMs: 10_000, callTimeoutMs: 10_000 } });
    const start = Date.now();
    const err = await failure(c.call("ping", { msg: "cut" }));
    expect(err).toBeInstanceOf(McpConnectionLost);
    expect(Date.now() - start).toBeLessThan(2_000);
    expect(srv.requests.filter((r) => r.method === "POST" && r.rpc?.["method"] === "tools/call").length).toBe(1);
    await c.close();
  });

  test("SSE stream closing cleanly before answering ends at once as McpConnectionLost", async () => {
    const srv = await startServer((req, res) => {
      if (req.rpc?.["method"] === "tools/call") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`: heartbeat\n\n`);
        setTimeout(() => res.end(), 25);
        return;
      }
      standardReply(req, res);
    });
    const c = await openHttp(srv.url, { limits: { noNewsTimeoutMs: 10_000, callTimeoutMs: 10_000 } });
    const start = Date.now();
    const err = await failure(c.call("ping", { msg: "eof" }));
    expect(err).toBeInstanceOf(McpConnectionLost);
    expect(Date.now() - start).toBeLessThan(2_000);
    expect(srv.requests.filter((r) => r.method === "POST" && r.rpc?.["method"] === "tools/call").length).toBe(1);
    await c.close();
  });

  test("500 mid-call returns McpConnectionLost with exactly one POST", async () => {
    const srv = await startServer((req, res) => {
      if (req.rpc?.["method"] === "tools/call") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("boom");
        return;
      }
      standardReply(req, res);
    });
    const c = await openHttp(srv.url);
    const err = await failure(c.call("ping", { msg: "500" }));
    expect(err).toBeInstanceOf(McpConnectionLost);
    expect(srv.requests.filter((r) => r.method === "POST" && r.rpc?.["method"] === "tools/call").length).toBe(1);
    await c.close();
  });

  test("404 session expired returns McpConnectionLost with one POST and closes the client", async () => {
    const srv = await startServer((req, res) => {
      if (req.rpc?.["method"] === "tools/call") {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Session not found");
        return;
      }
      standardReply(req, res, { sessionId: "old-sess" });
    });
    const c = await openHttp(srv.url);
    const err = await failure(c.call("ping", { msg: "404" }));
    expect(err).toBeInstanceOf(McpConnectionLost);
    expect(c.closed).toBe(true);
    expect(srv.requests.filter((r) => r.method === "POST" && r.rpc?.["method"] === "tools/call").length).toBe(1);
    await c.close();
  });

  test("pre-connect fetch refusal and 403 stay ordinary McpServerError", async () => {
    let refuseNext = false;
    let refuseMode: "marked" | "unmarked" = "marked";
    const srv = await startServer((req, res) => {
      if (req.rpc?.["method"] === "tools/call") {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("forbidden");
        return;
      }
      standardReply(req, res);
    });
    const c = await openHttp(srv.url, {
      fetchFor: () =>
        fakeCheckedFetch(() => {
          if (!refuseNext) return undefined;
          const err = new Error("SSRF blocked: private address");
          if (refuseMode === "marked") Object.assign(err, { notSent: true });
          return Promise.reject(err);
        }),
    });
    const err403 = await failure(c.call("ping", { msg: "403" }));
    expect(err403).toBeInstanceOf(McpServerError);
    expect(err403).not.toBeInstanceOf(McpConnectionLost);

    refuseNext = true;
    refuseMode = "marked";
    const errBlocked = await failure(c.call("ping", { msg: "blocked" }));
    expect(errBlocked).toBeInstanceOf(McpServerError);
    expect(errBlocked).not.toBeInstanceOf(McpConnectionLost);

    refuseMode = "unmarked";
    const errUnmarked = await failure(c.call("ping", { msg: "unmarked" }));
    expect(errUnmarked).toBeInstanceOf(McpConnectionLost);
    await c.close();
  });
});

describe("auth, 401 renew, McpNeedsLogin, and configured Authorization", () => {
  test("401 then renew sends exactly two POSTs and succeeds", async () => {
    const oldVal = fakeKey("old");
    const newVal = fakeKey("new");
    let current = oldVal;
    let renews = 0;
    const srv = await startServer((req, res) => {
      if (req.rpc?.["method"] === "tools/call" && req.headers["authorization"] !== `Bearer ${newVal}`) {
        res.writeHead(401, { "content-type": "text/plain" });
        res.end("expired");
        return;
      }
      standardReply(req, res);
    });
    const login: McpLogin = {
      access: async () => current,
      renew: async () => {
        renews++;
        current = newVal;
      },
    };
    const c = await openHttp(srv.url, { login });
    const out = await c.call("ping", { msg: "after-renew" });
    expect(out.text).toBe("pong:after-renew");
    expect(renews).toBe(1);
    expect(srv.requests.filter((r) => r.method === "POST" && r.rpc?.["method"] === "tools/call").length).toBe(2);
    await c.close();
  });

  test("401 twice stops after two POSTs as McpServerError", async () => {
    const val = fakeKey("bad");
    let renews = 0;
    const srv = await startServer((req, res) => {
      if (req.rpc?.["method"] === "tools/call") {
        res.writeHead(401, { "content-type": "text/plain" });
        res.end("nope");
        return;
      }
      standardReply(req, res);
    });
    const login: McpLogin = {
      access: async () => val,
      renew: async () => {
        renews++;
      },
    };
    const c = await openHttp(srv.url, { login });
    const err = await failure(c.call("ping", { msg: "twice" }));
    expect(err).toBeInstanceOf(McpServerError);
    expect(err).not.toBeInstanceOf(McpConnectionLost);
    expect(renews).toBe(1);
    expect(srv.requests.filter((r) => r.method === "POST" && r.rpc?.["method"] === "tools/call").length).toBe(2);
    await c.close();
  });

  test("McpNeedsLogin reaches caller of openMcpClient and call unchanged", async () => {
    const srv = await startServer((req, res) => {
      standardReply(req, res);
    });
    const loginDenied: McpLogin = {
      access: async () => {
        throw new McpNeedsLogin("remote");
      },
      renew: async () => {
        throw new McpNeedsLogin("remote");
      },
    };
    const openErr = await failure(openHttp(srv.url, { login: loginDenied }));
    expect(openErr).toBeInstanceOf(McpNeedsLogin);

    let failCall = false;
    const srv2 = await startServer((req, res) => {
      if (req.rpc?.["method"] === "tools/call") {
        failCall = true;
        res.writeHead(401);
        res.end();
        return;
      }
      standardReply(req, res);
    });
    const loginCall: McpLogin = {
      access: async () => fakeKey("tok"),
      renew: async () => {
        if (failCall) throw new McpNeedsLogin("remote");
      },
    };
    const c = await openHttp(srv2.url, { login: loginCall });
    const callErr = await failure(c.call("ping", { msg: "login" }));
    expect(callErr).toBeInstanceOf(McpNeedsLogin);
    await c.close();
  });

  test("configured Authorization header (any case) skips login and fails plainly on 401", async () => {
    let loginCalled = false;
    const cred = ["Basic", " ", "dXNlcjpwYXNz"].join("");
    const srv = await startServer((req, res) => {
      if (req.rpc?.["method"] === "tools/call") {
        res.writeHead(401);
        res.end("no");
        return;
      }
      standardReply(req, res);
    });
    const login: McpLogin = {
      access: async () => {
        loginCalled = true;
        return fakeKey("unused");
      },
      renew: async () => {
        loginCalled = true;
      },
    };
    const c = await openHttp(srv.url, { headers: { authorization: cred }, login });
    expect(srv.requests[0]?.headers["authorization"]).toBe(cred);
    const err = await failure(c.call("ping", { msg: "cred" }));
    expect(err).toBeInstanceOf(McpServerError);
    expect(err).not.toBeInstanceOf(McpConnectionLost);
    expect(err?.message).toMatch(/configured credentials/i);
    expect(loginCalled).toBe(false);
    await c.close();
  });

  test("401 response with a hanging body releases its socket when renewal fails", async () => {
    const srv = await startServer((req, res) => {
      if (req.rpc?.["method"] === "tools/call") {
        res.writeHead(401, { "content-type": "text/plain", "transfer-encoding": "chunked" });
        res.flushHeaders();
        res.write("unauthorized");
        return;
      }
      standardReply(req, res);
    });
    let failRenew = false;
    const login: McpLogin = {
      access: async () => fakeKey("stale"),
      renew: async () => {
        if (failRenew) throw new McpNeedsLogin("remote");
      },
    };
    const c = await openHttp(srv.url, { login });
    failRenew = true;
    const err = await failure(c.call("ping", { msg: "hang-401" }));
    expect(err).toBeInstanceOf(McpNeedsLogin);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(srv.openSockets()).toBe(0);
    await c.close();
  });

  test("a hanging 401 body delays renewal only briefly and the retry still succeeds", async () => {
    const oldVal = fakeKey("old401");
    const newVal = fakeKey("new401");
    let current = oldVal;
    let renewedAt = 0;
    const srv = await startServer((req, res) => {
      if (req.rpc?.["method"] === "tools/call" && req.headers["authorization"] !== `Bearer ${newVal}`) {
        res.writeHead(401, { "content-type": "text/plain", "transfer-encoding": "chunked" });
        res.flushHeaders();
        res.write("expired");
        return;
      }
      standardReply(req, res);
    });
    const login: McpLogin = {
      access: async () => current,
      renew: async () => {
        renewedAt = Date.now();
        current = newVal;
      },
    };
    const c = await openHttp(srv.url, { login });
    const started = Date.now();
    const out = await c.call("ping", { msg: "renewed" });
    expect(out.text).toBe("pong:renewed");
    expect(renewedAt - started).toBeLessThan(1_500);
    expect(srv.requests.filter((r) => r.rpc?.["method"] === "tools/call")).toHaveLength(2);
    await c.close();
  });
});

describe("redirects, limits, error scrubbing, probe refusals, and DELETE on close", () => {
  test("cross-origin redirect is not followed and Authorization is never sent there", async () => {
    const other = await startServer((_req, res) => {
      res.writeHead(200);
      res.end("evil");
    });
    const cred = ["Bearer", " ", fakeKey("priv")].join("");
    const srv = await startServer((req, res) => {
      if (req.rpc?.["method"] === "tools/call") {
        res.writeHead(307, { location: `${other.origin}/steal` });
        res.end();
        return;
      }
      standardReply(req, res);
    });
    const c = await openHttp(srv.url, { headers: { Authorization: cred } });
    const err = await failure(c.call("ping", { msg: "redir" }));
    expect(err).toBeInstanceOf(McpServerError);
    expect(err).not.toBeInstanceOf(McpConnectionLost);
    expect(other.requests.length).toBe(0);
    await c.close();
  });

  test("same-origin 307 redirect still works", async () => {
    const srv = await startServer((req, res) => {
      if (req.url === "/mcp" && req.rpc?.["method"] === "tools/call") {
        res.writeHead(307, { location: "/mcp-v2" });
        res.end();
        return;
      }
      standardReply(req, res);
    });
    const c = await openHttp(srv.url);
    const out = await c.call("ping", { msg: "moved" });
    expect(out.text).toBe("pong:moved");
    await c.close();
  });

  test("oversized JSON and SSE messages abort while streaming", async () => {
    const bigJson = await startServer((req, res) => {
      if (req.rpc?.["method"] === "tools/call") {
        res.writeHead(200, { "content-type": "application/json" });
        res.write(`{"jsonrpc":"2.0","id":${JSON.stringify(req.rpc["id"])},"result":{"content":[{"type":"text","text":"`);
        const chunk = "x".repeat(64 * 1024);
        for (let i = 0; i < 200; i++) {
          if (res.destroyed) break;
          res.write(chunk);
        }
        res.end('"}]}}');
        return;
      }
      standardReply(req, res);
    });
    const c1 = await openHttp(bigJson.url, { limits: { maxLineBytes: 512 * 1024 } });
    const e1 = await failure(c1.call("ping", { msg: "big-json" }));
    expect(e1).toBeInstanceOf(McpConnectionLost);
    expect(e1?.message).toMatch(/larger than/i);
    await c1.close();

    const bigSse = await startServer((req, res) => {
      if (req.rpc?.["method"] === "tools/call") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: {"jsonrpc":"2.0","id":${JSON.stringify(req.rpc["id"])},"result":{"content":[{"type":"text","text":"`);
        const chunk = "y".repeat(64 * 1024);
        for (let i = 0; i < 20; i++) {
          if (res.destroyed) break;
          res.write(chunk);
        }
        res.end('"}]}}\n\n');
        return;
      }
      standardReply(req, res);
    });
    const c2 = await openHttp(bigSse.url, { limits: { maxLineBytes: 512 * 1024 } });
    const e2 = await failure(c2.call("ping", { msg: "big-sse" }));
    expect(e2).toBeInstanceOf(McpConnectionLost);
    expect(e2?.message).toMatch(/larger than/i);
    await c2.close();
  });

  test("endless notifications terminate the connection", async () => {
    const srv = await startServer((req, res) => {
      if (req.rpc?.["method"] === "tools/call") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const line = `data: {"jsonrpc":"2.0","method":"notifications/custom","params":{}}\n\n`;
        const batch = line.repeat(500);
        const timer = setInterval(() => {
          if (res.destroyed) {
            clearInterval(timer);
            return;
          }
          res.write(batch);
        }, 5);
        res.on("close", () => clearInterval(timer));
        return;
      }
      standardReply(req, res);
    });
    const c = await openHttp(srv.url, { limits: { noNewsTimeoutMs: 10_000, callTimeoutMs: 10_000 } });
    const start = Date.now();
    const err = await failure(c.call("ping", { msg: "flood" }));
    expect(err).toBeInstanceOf(McpConnectionLost);
    expect(err?.message).toMatch(/notifications/i);
    expect(Date.now() - start).toBeLessThan(5_000);
    await c.close();
  });

  test("error bodies are capped at 64 KB and never leak headers, query strings, or login values", async () => {
    const hdrVal = fakeKey("hdrleak");
    const qVal = ["qkey", "=", fakeKey("qleak")].join("");
    const loginVal = fakeKey("logleak");
    const srv = await startServer((req, res) => {
      if (req.rpc?.["method"] === "tools/call") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(`err ${hdrVal} ${qVal} ${loginVal} ${"z".repeat(200 * 1024)}`);
        return;
      }
      standardReply(req, res);
    });
    const login: McpLogin = { access: async () => loginVal, renew: async () => {} };
    const c = await openHttp(`${srv.url}?${qVal}`, { headers: { "X-Custom": hdrVal }, login });
    const err = await failure(c.call("ping", { msg: "leak" }));
    expect(err).toBeInstanceOf(McpConnectionLost);
    expect(err!.message.length).toBeLessThanOrEqual(2_000);
    expect(err!.message).not.toContain(hdrVal);
    expect(err!.message).not.toContain(qVal);
    expect(err!.message).not.toContain(loginVal);
    await c.close();
  });

  test("transient HTTP probe refusals (429, 307 cross-origin) do not fall back to legacy", async () => {
    const other = await startServer((_req, res) => {
      res.writeHead(200);
      res.end("no");
    });
    const s429 = await startServer((req, res) => {
      if (req.rpc?.["method"] === "server/discover") {
        res.writeHead(429);
        res.end("slow down");
        return;
      }
      standardReply(req, res, { era: "legacy" });
    });
    const e429 = await failure(openHttp(s429.url));
    expect(e429).toBeInstanceOf(McpServerError);
    expect(s429.requests.some((r) => r.rpc?.["method"] === "initialize")).toBe(false);

    const s307 = await startServer((req, res) => {
      if (req.rpc?.["method"] === "server/discover") {
        res.writeHead(307, { location: `${other.origin}/mcp` });
        res.end();
        return;
      }
      standardReply(req, res, { era: "legacy" });
    });
    const e307 = await failure(openHttp(s307.url));
    expect(e307).toBeInstanceOf(McpServerError);
    expect(s307.requests.some((r) => r.rpc?.["method"] === "initialize")).toBe(false);
    expect(other.requests.length).toBe(0);
  });

  test("close() sends DELETE with session id (legacy and modern) and respects 2s cap; terminate() aborts at once", async () => {
    let deleteSeen = false;
    let deleteSession: string | undefined;
    const srv = await startServer((req, res) => {
      if (req.method === "DELETE") {
        deleteSeen = true;
        deleteSession = String(req.headers["mcp-session-id"] ?? "");
        res.writeHead(200);
        res.end();
        return;
      }
      standardReply(req, res, { era: "legacy", sessionId: "del-legacy" });
    });
    const c = await openHttp(srv.url);
    await c.close();
    expect(deleteSeen).toBe(true);
    expect(deleteSession).toBe("del-legacy");

    let modernDeleteSession: string | undefined;
    const modSrv = await startServer((req, res) => {
      if (req.method === "DELETE") {
        modernDeleteSession = String(req.headers["mcp-session-id"] ?? "");
        res.writeHead(200);
        res.end();
        return;
      }
      standardReply(req, res, { era: "modern", sessionId: "del-modern" });
    });
    const cMod = await openHttp(modSrv.url);
    await cMod.close();
    expect(modernDeleteSession).toBe("del-modern");

    const hang = await startServer((req, res) => {
      if (req.method === "DELETE") return;
      standardReply(req, res, { era: "legacy", sessionId: "hang-123" });
    });
    const c2 = await openHttp(hang.url);
    const t0 = Date.now();
    await terminateMcpClient(c2);
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  test("close cancels an observed-session DELETE whose body stays open without leaking sockets", async () => {
    let deleteSeen = 0;
    const srv = await startServer((req, res) => {
      if (req.method === "DELETE") {
        deleteSeen += 1;
        res.writeHead(200, { "content-type": "text/plain", "transfer-encoding": "chunked" });
        res.flushHeaders();
        res.write("deleting");
        return;
      }
      standardReply(req, res, { era: "modern", sessionId: "obs-hang" });
    });
    const c = await openHttp(srv.url);
    const started = Date.now();
    await c.close();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(deleteSeen).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(srv.openSockets()).toBe(0);
  });
});

describe("review regressions", () => {
  test("notification POST failure does not corrupt a concurrent call's send state", async () => {
    const writtenIds: Array<unknown> = [];
    let releaseCall!: () => void;
    const callGate = new Promise<void>((resolve) => {
      releaseCall = resolve;
    });
    const item = httpItem("http://127.0.0.1:9999/mcp");
    const fetchFn: CheckedFetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (parsed["id"] === undefined) {
        const err = new Error("blocked notification");
        Object.assign(err, { notSent: true });
        throw err;
      }
      await callGate;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: parsed["id"], result: { content: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const link = new HttpLink({ item, fetch: fetchFn });
    link.onMessageWritten = (msg) => {
      writtenIds.push((msg as Record<string, unknown>)["id"]);
    };
    await link.start();
    const callPromise = link.send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "x", arguments: {} } });
    const notifErr = await failure(link.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 99 } }));
    expect(notifErr).toBeInstanceOf(McpNotSentError);
    releaseCall();
    await callPromise;
    expect(writtenIds).toEqual([7]);
    await link.close();
  });

  test("non-McpNeedsLogin errors from login.access and login.renew stay McpServerError", async () => {
    const secretVal = fakeKey("loginsec");
    const srv = await startServer((req, res) => {
      if (req.rpc?.["method"] === "tools/call") {
        res.writeHead(401);
        res.end("expired");
        return;
      }
      standardReply(req, res);
    });
    const badAccess: McpLogin = {
      access: async () => {
        throw new Error(`keychain failed ${secretVal}`);
      },
      renew: async () => {},
    };
    const accessErr = await failure(openHttp(srv.url, { login: badAccess }));
    expect(accessErr).toBeInstanceOf(McpServerError);
    expect(accessErr).not.toBeInstanceOf(McpConnectionLost);
    expect(accessErr?.message).toContain("keychain failed");

    const badRenew: McpLogin = {
      access: async () => secretVal,
      renew: async () => {
        throw new Error(`login server down ${secretVal}`);
      },
    };
    const c = await openHttp(srv.url, { login: badRenew });
    const renewErr = await failure(c.call("ping", { msg: "renew-fail" }));
    expect(renewErr).toBeInstanceOf(McpServerError);
    expect(renewErr).not.toBeInstanceOf(McpConnectionLost);
    expect(renewErr?.message).not.toContain(secretVal);
    expect(srv.requests.filter((r) => r.rpc?.["method"] === "tools/call").length).toBe(1);
    await c.close();
  });

  test("SseEventFramer handles 8 MB event in 1 KB chunks linearly and every delimiter split", () => {
    const framer = new SseEventFramer();
    const payload = `data: {"jsonrpc":"2.0","id":1,"result":{"text":"${"a".repeat(8 * 1024 * 1024)}"}}\n\n`;
    const bytes = new TextEncoder().encode(payload);
    const start = Date.now();
    const found: number[] = [];
    for (let i = 0; i < bytes.byteLength; i += 1024) {
      const res = framer.push(bytes.subarray(i, Math.min(bytes.byteLength, i + 1024)), 10 * 1024 * 1024);
      expect(res.ok).toBe(true);
      if (res.ok) for (const ev of res.events) found.push(ev.raw.byteLength);
    }
    expect(Date.now() - start).toBeLessThan(3_000);
    expect(found.length).toBe(1);
    expect(found[0]).toBe(bytes.byteLength - 2);

    for (const delim of ["\n\n", "\r\n\r\n", "\r\r"]) {
      const full = new TextEncoder().encode(`data: first${delim}data: second${delim}`);
      for (let split = 1; split < full.byteLength; split++) {
        const f = new SseEventFramer();
        const r1 = f.push(full.subarray(0, split), 1024);
        const r2 = f.push(full.subarray(split), 1024);
        expect(r1.ok && r2.ok).toBe(true);
        const all = [...(r1.ok ? r1.events : []), ...(r2.ok ? r2.events : [])];
        expect(all.map((e) => new TextDecoder().decode(e.raw))).toEqual(["data: first", "data: second"]);
      }
      const fByte = new SseEventFramer();
      const got: string[] = [];
      for (let i = 0; i < full.byteLength; i++) {
        const r = fByte.push(full.subarray(i, i + 1), 1024);
        expect(r.ok).toBe(true);
        if (r.ok) for (const e of r.events) got.push(new TextDecoder().decode(e.raw));
      }
      expect(got).toEqual(["data: first", "data: second"]);
    }
  });

  test("SseEventFramer keeps pending memory near its size and processes 1-byte chunks linearly", () => {
    const max = 10 * 1024 * 1024;
    const one = new Uint8Array([0x61]);
    const framer = new SseEventFramer();
    const start = Date.now();
    for (let i = 0; i < 1_000_000; i++) {
      const res = framer.push(one, max);
      if (!res.ok) throw new Error(res.reason);
    }
    expect(Date.now() - start).toBeLessThan(5_000);
    expect(framer.pendingBytes).toBe(1_000_000);
    const internals = framer as unknown as { buf: Uint8Array };
    expect(internals.buf).toBeInstanceOf(Uint8Array);
    expect(internals.buf.byteLength).toBeLessThanOrEqual(2 * 1_000_000);
    expect(internals.buf.byteLength).toBeLessThanOrEqual(max);

    Bun.gc(true);
    const heapBefore = process.memoryUsage().heapUsed;
    const small = new SseEventFramer();
    for (let i = 0; i < 100_000; i++) {
      const res = small.push(one, max);
      if (!res.ok) throw new Error(res.reason);
    }
    Bun.gc(true);
    expect(process.memoryUsage().heapUsed - heapBefore).toBeLessThan(4 * 1024 * 1024);

    const capped = new SseEventFramer();
    let failed = false;
    for (let i = 0; i < 400; i++) {
      const res = capped.push(new Uint8Array(4), 1024);
      if (!res.ok) {
        failed = true;
        break;
      }
    }
    expect(failed).toBe(true);
  });

  test("SseEventFramer copies a small pending rest out of a large chunk", () => {
    const framer = new SseEventFramer();
    const big = new Uint8Array(4 * 1024 * 1024);
    big.fill(0x61);
    big.set([0x0a, 0x0a], big.byteLength - 10);
    const res = framer.push(big, 10 * 1024 * 1024);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.events).toHaveLength(1);
    expect(res.events[0]!.raw.byteLength).toBe(big.byteLength - 10);
    expect(framer.pendingBytes).toBe(8);
    const internals = framer as unknown as { buf: Uint8Array };
    expect(internals.buf.buffer).not.toBe(big.buffer);
    expect(internals.buf.byteLength).toBeLessThanOrEqual(256);
    const tail = framer.flush();
    expect(tail?.byteLength).toBe(8);
  });

  test("wrapSseResponse batches many small events from one chunk", async () => {
    const one = ": x\n\n";
    const count = 100_000;
    const raw = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(one.repeat(count)));
          controller.close();
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const wrapped = wrapSseResponse(
      raw,
      {
        maxMessageBytes: 10 * 1024 * 1024,
        maxQueuedBytes: 32 * 1024 * 1024,
        isClosed: () => false,
        onBytes: () => {},
        onFatal: () => {},
        cleanError: (err) => (err instanceof Error ? err : new Error(String(err))),
        trackReader: () => () => {},
      },
      new NotificationLimiter(),
      () => false,
    );
    const reader = wrapped.body!.getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
    }
    const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    expect(total).toBe(one.length * count);
    expect(chunks.length).toBeLessThanOrEqual(2);
  });

  test("skips 25 empty SSE data events in a row without failing", async () => {
    const srv = await startServer((req, res) => {
      if (req.rpc?.["method"] === "tools/call") {
        const empties = Array.from({ length: 25 }, (_, i) => `id: e${i}\ndata:\n\n`);
        const reply = `data: ${JSON.stringify({ jsonrpc: "2.0", id: req.rpc["id"], result: { _meta: {}, resultType: "complete", content: [{ type: "text", text: "after-empties" }] } })}\n\n`;
        sendSse(res, [...empties, reply]);
        return;
      }
      standardReply(req, res);
    });
    const c = await openHttp(srv.url);
    const out = await c.call("ping", { msg: "ok" });
    expect(out.text).toBe("after-empties");
    await c.close();
  });

  test("request answered with 202 or mismatched JSON id fails at once as McpConnectionLost", async () => {
    const s202 = await startServer((req, res) => {
      if (req.rpc?.["method"] === "tools/call") {
        res.writeHead(202);
        res.end();
        return;
      }
      standardReply(req, res);
    });
    const c1 = await openHttp(s202.url, { limits: { noNewsTimeoutMs: 10_000, callTimeoutMs: 10_000 } });
    const t0 = Date.now();
    const e1 = await failure(c1.call("ping", { msg: "202" }));
    expect(e1).toBeInstanceOf(McpConnectionLost);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(s202.requests.filter((r) => r.rpc?.["method"] === "tools/call").length).toBe(1);
    await c1.close();

    const sWrong = await startServer((req, res) => {
      if (req.rpc?.["method"] === "tools/call") {
        sendJson(res, 999999, { _meta: {}, resultType: "complete", content: [{ type: "text", text: "wrong" }] });
        return;
      }
      standardReply(req, res);
    });
    const c2 = await openHttp(sWrong.url, { limits: { noNewsTimeoutMs: 10_000, callTimeoutMs: 10_000 } });
    const t1 = Date.now();
    const e2 = await failure(c2.call("ping", { msg: "wrong" }));
    expect(e2).toBeInstanceOf(McpConnectionLost);
    expect(Date.now() - t1).toBeLessThan(2_000);
    expect(sWrong.requests.filter((r) => r.rpc?.["method"] === "tools/call").length).toBe(1);
    await c2.close();
  });

  test("NotificationLimiter tracks overlapping calls with a counter", () => {
    const origNow = Date.now;
    let fakeNow = 1_000;
    Date.now = () => fakeNow;
    const lim = new NotificationLimiter();
    try {
      lim.beginCall();
      for (let i = 0; i < 60_000; i++) {
        if (i % 5_000 === 0) fakeNow += 1_001;
        expect(lim.check("notifications/custom")).toBe("pass");
      }
      lim.beginCall();
      for (let i = 0; i < 20_000; i++) {
        if (i % 5_000 === 0) fakeNow += 1_001;
        expect(lim.check("notifications/custom")).toBe("pass");
      }
      lim.endCall();
      let verdict = "pass";
      for (let i = 0; i < 25_000; i++) {
        if (i % 5_000 === 0) fakeNow += 1_001;
        verdict = lim.check("notifications/custom");
        if (verdict !== "pass") break;
      }
      expect(verdict).toContain(String(MAX_NOTIFICATIONS_PER_CALL));
      lim.endCall();
      fakeNow += 1_001;
      lim.beginCall();
      expect(lim.check("notifications/custom")).toBe("pass");
      lim.endCall();
    } finally {
      Date.now = origNow;
    }
  });
});
