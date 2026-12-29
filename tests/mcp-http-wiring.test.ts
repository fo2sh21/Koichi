import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import http from "node:http";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import type { CheckedFetch, KeychainStore } from "../src/mcp/link.ts";
import { createMcpSet } from "../src/mcp/service.ts";
import { createMcpWiring, mcpFetchFor, mcpLoginFor } from "../src/mcp/wiring.ts";
import type { McpCallContext } from "../src/mcp/types.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

setDefaultTimeout(20_000);

const HUMAN: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };
const closers: Array<() => Promise<void>> = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function memoryKeychain(): KeychainStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get: async (name) => data.get(name) ?? null,
    set: async (name, value) => {
      data.set(name, value);
    },
    delete: async (name) => data.delete(name),
  };
}

function sendJson(res: http.ServerResponse, id: unknown, result: unknown, headers?: Record<string, string>): void {
  res.writeHead(200, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
}

async function startServer(requireHeaders: Record<string, string>) {
  const requests: Array<{ rpc?: Record<string, unknown>; headers: http.IncomingHttpHeaders }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "GET") {
        res.writeHead(405);
        res.end();
        return;
      }
      let rpc: Record<string, unknown> | undefined;
      try {
        rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {}
      requests.push({ ...(rpc ? { rpc } : {}), headers: req.headers });
      for (const [name, value] of Object.entries(requireHeaders)) {
        if (req.headers[name.toLowerCase()] !== value) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
      }
      const method = rpc?.["method"];
      if (method === "server/discover") {
        sendJson(res, rpc?.["id"], {
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "api", version: "1.0" } },
          resultType: "complete",
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} },
        }, { "mcp-session-id": "s-wire" });
        return;
      }
      if (method === "tools/list") {
        sendJson(res, rpc?.["id"], {
          _meta: {},
          resultType: "complete",
          ttlMs: 0,
          cacheScope: "private",
          tools: [{ name: "ping", description: "Ping.", inputSchema: { type: "object", properties: {} } }],
        }, { "mcp-session-id": "s-wire" });
        return;
      }
      if (method === "resources/list") {
        sendJson(res, rpc?.["id"], { _meta: {}, resultType: "complete", ttlMs: 0, cacheScope: "private", resources: [] }, { "mcp-session-id": "s-wire" });
        return;
      }
      if (method === "resources/templates/list") {
        sendJson(res, rpc?.["id"], { _meta: {}, resultType: "complete", ttlMs: 0, cacheScope: "private", resourceTemplates: [] }, { "mcp-session-id": "s-wire" });
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const close = () => new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
  closers.push(close);
  return { url: `http://127.0.0.1:${port}/mcp`, requests };
}

describe("MCP HTTP wiring", () => {
  test("loopback is allowed only for a loopback server address", async () => {
    const failure = (p: Promise<unknown>): Promise<Error> =>
      p.then(() => new Error("expected a refusal"), (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const local = outsideItem("mcp-server", "local", { url: "http://127.0.0.1:1/mcp" }, { layer: "user", definedIn: "config.json" });
    const publicItem = outsideItem("mcp-server", "public", { url: "https://example.test/mcp" }, { layer: "user", definedIn: "config.json" });
    const localErr = await failure(mcpFetchFor(local)("http://127.0.0.1:1/"));
    expect(localErr.message).not.toContain("Plain HTTP");
    const publicErr = await failure(mcpFetchFor(publicItem)("http://127.0.0.1:1/"));
    expect(publicErr.message).toBe("Plain HTTP is not allowed for 127.0.0.1.");
  });

  test("loginFor is undefined without a keychain and returns a quiet login with one", async () => {
    const entry = {
      item: outsideItem("mcp-server", "api", { url: "https://api.example.test/mcp" }, { layer: "user", definedIn: "config.json" }),
    };
    const without = createMcpWiring({ stateDir: "/tmp/state", keychain: null });
    expect(without.loginFor(entry)).toBeUndefined();
    const keychain = memoryKeychain();
    const withKeychain = createMcpWiring({ stateDir: "/tmp/state", keychain });
    const login = withKeychain.loginFor(entry);
    expect(login).toBeDefined();
    expect(await login!.access()).toBeUndefined();
    const stdio = {
      item: outsideItem("mcp-server", "local", { command: process.execPath }, { layer: "user", definedIn: "config.json" }),
    };
    expect(mcpLoginFor({ stateDir: "/tmp/state", keychain })(stdio)).toBeUndefined();
    expect(createMcpWiring({ stateDir: "/tmp/state", keychain }).env).toBe(process.env);
  });

  test("createMcpSet passes fetchFor, loginFor and env to the connection", async () => {
    const supplied = "LoginValue-1234567890";
    const srv = await startServer({ authorization: `Bearer ${supplied}`, "x-env": "WiredValue" });
    const root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-http-wiring-")));
    dirs.push(root);
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const approvals = new OutsideApprovals(stateDir);
    const launcher = new OutsideLauncher({ stateDir, approvals });
    closers.push(() => launcher.close());
    const item = outsideItem(
      "mcp-server",
      "api",
      { url: srv.url, headers: { "X-Env": "${WIRE_VALUE}" } },
      { layer: "user", definedIn: "config.json" },
    );
    approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN);
    const fetched: string[] = [];
    const fetchFor = (): CheckedFetch => async (url, init) => {
      fetched.push(String(url));
      return globalThis.fetch(url, { ...init, redirect: "manual" });
    };
    const loginCalls: string[] = [];
    const loginFor = (entry: { item: { name: string } }) => {
      loginCalls.push(entry.item.name);
      return { access: async () => supplied, renew: async () => {} };
    };
    const mcp = createMcpSet({
      config: { servers: [{ item }], showInFull: [], errors: [] },
      stateDir,
      projectRoot,
      approvals,
      launcher,
      store: openDefinitionStore(stateDir),
      allowed: openAllowedTools(stateDir),
      fetchFor,
      loginFor,
      env: { WIRE_VALUE: "WiredValue" },
    });
    closers.push(() => mcp.close());
    const ctx: McpCallContext = { sessionId: "s1", projectRoot, mayStart: true, acceptClean: false };
    const out = await mcp.search({ server: "api" }, ctx);
    expect(out).toContain("api__ping");
    expect(fetched.length).toBeGreaterThan(0);
    expect(loginCalls).toContain("api");
    expect(srv.requests.every((r) => r.headers.authorization === `Bearer ${supplied}`)).toBe(true);
    expect(srv.requests.some((r) => r.headers["x-env"] === "WiredValue")).toBe(true);
  });
});
