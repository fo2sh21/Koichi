import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import http from "node:http";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpConnections } from "../src/mcp/connections.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import type { CheckedFetch } from "../src/mcp/link.ts";
import { McpServerError, type McpCallContext } from "../src/mcp/types.ts";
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

function failure(promise: Promise<unknown>): Promise<Error | undefined> {
  return promise.then(
    () => undefined,
    (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
  );
}

const plainCheckedFetch: CheckedFetch = (url, init) => globalThis.fetch(url, { ...init, redirect: "manual" });

async function startServer(onCall?: (res: http.ServerResponse) => void) {
  const requests: Array<{ method: string; rpc?: Record<string, unknown> }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      let rpc: Record<string, unknown> | undefined;
      try {
        if (body) rpc = JSON.parse(body) as Record<string, unknown>;
      } catch {}
      requests.push({ method: req.method ?? "GET", rpc });
      if (req.method === "GET") {
        res.writeHead(405);
        res.end();
        return;
      }
      if (req.method === "DELETE") {
        res.writeHead(200);
        res.end();
        return;
      }
      const method = rpc?.["method"];
      if (method === "server/discover") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s-http" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: rpc?.["id"],
          result: {
            _meta: { "io.modelcontextprotocol/serverInfo": { name: "api", version: "1.0" } },
            resultType: "complete",
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {} },
          },
        }));
        return;
      }
      if (method === "tools/call") {
        if (onCall) {
          onCall(res);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: rpc?.["id"],
          result: { _meta: {}, resultType: "complete", content: [{ type: "text", text: "ok" }] },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const url = `http://127.0.0.1:${addr.port}/mcp`;
  const close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  closers.push(close);
  return { url, requests, close };
}

function setup(recheckMs = 60) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mcp-http-conn-")));
  dirs.push(dir);
  const project = join(dir, "proj");
  const stateDir = join(dir, "state");
  const approvals = new OutsideApprovals(stateDir);
  const launcher = new OutsideLauncher({ stateDir, approvals, recheckMs });
  const store = openDefinitionStore(stateDir);
  const conn = createMcpConnections({
    projectRoot: project,
    approvals,
    launcher,
    store,
    fetchFor: () => plainCheckedFetch,
    recheckMs,
  });
  closers.push(() => conn.close());
  closers.push(() => launcher.close());
  const ctx = (sessionId = "s1"): McpCallContext => ({
    sessionId,
    projectRoot: project,
    mayStart: true,
    acceptClean: false,
  });
  return { project, stateDir, approvals, launcher, store, conn, ctx };
}

describe("HTTP MCP connections", () => {
  test("never connects just because an http server is configured", async () => {
    const srv = await startServer();
    const s = setup();
    const item = outsideItem("mcp-server", "api", { url: srv.url }, { layer: "user", definedIn: "config.json" });
    s.approvals.approve(item, inspectItem(item, { projectRoot: s.project }), HUMAN);
    expect(s.conn.refreshApproval({ item })).not.toBeNull();
    expect(s.conn.liveClientFor("s1", "api")).toBeNull();
    expect(srv.requests.length).toBe(0);
  });

  test("shares one client per session and server, and separates different sessions", async () => {
    const srv = await startServer();
    const s = setup();
    const item = outsideItem("mcp-server", "api", { url: srv.url }, { layer: "user", definedIn: "config.json" });
    s.approvals.approve(item, inspectItem(item, { projectRoot: s.project }), HUMAN);
    const a1 = await s.conn.ensureClient({ item }, s.ctx("s1"));
    const a2 = await s.conn.ensureClient({ item }, s.ctx("s1"));
    expect(a1.client).toBe(a2.client);
    const b1 = await s.conn.ensureClient({ item }, s.ctx("s2"));
    expect(b1.client).not.toBe(a1.client);
    expect(srv.requests.filter((r) => r.rpc?.["method"] === "server/discover").length).toBe(2);
  });

  test("refuses an unapproved http server without connecting", async () => {
    const srv = await startServer();
    const s = setup();
    const item = outsideItem("mcp-server", "api", { url: srv.url }, { layer: "user", definedIn: "config.json" });
    const err = await failure(s.conn.ensureClient({ item }, s.ctx()));
    expect(err?.message).toContain("needs approval");
    expect(srv.requests.length).toBe(0);
  });

  test("removing approval while idle closes the client (same process and another process)", async () => {
    const srv = await startServer();
    const s = setup(50);
    const item = outsideItem("mcp-server", "api", { url: srv.url }, { layer: "user", definedIn: "config.json" });
    s.approvals.approve(item, inspectItem(item, { projectRoot: s.project }), HUMAN);

    const { client: c1 } = await s.conn.ensureClient({ item }, s.ctx("s1"));
    expect(c1.closed).toBe(false);
    s.approvals.remove("mcp-server", "api");
    expect(c1.closed).toBe(true);
    expect(s.conn.liveClientFor("s1", "api")).toBeNull();

    s.approvals.approve(item, inspectItem(item, { projectRoot: s.project }), HUMAN);
    const { client: c2 } = await s.conn.ensureClient({ item }, s.ctx("s2"));
    expect(c2.closed).toBe(false);
    const otherApprovals = new OutsideApprovals(s.stateDir);
    otherApprovals.remove("mcp-server", "api");

    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && !c2.closed) await Bun.sleep(25);
    expect(c2.closed).toBe(true);
    expect(s.conn.liveClientFor("s2", "api")).toBeNull();
  });

  test("removing approval mid-call aborts the call at once", async () => {
    const srv = await startServer((_res) => {
      // Hold the response open until aborted.
    });
    const s = setup(50);
    const item = outsideItem("mcp-server", "api", { url: srv.url }, { layer: "user", definedIn: "config.json" });
    s.approvals.approve(item, inspectItem(item, { projectRoot: s.project }), HUMAN);
    const { client } = await s.conn.ensureClient({ item }, s.ctx());
    const callErrPromise = failure(client.call("slow", {}));
    await Bun.sleep(50);
    const t0 = Date.now();
    s.approvals.remove("mcp-server", "api");
    const err = await callErrPromise;
    expect(err).toBeDefined();
    expect(client.closed).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  test("removing approval mid-connect aborts at once, sends no more requests, and allows a later start", async () => {
    let firstDiscover!: () => void;
    const firstDiscoverP = new Promise<void>((resolve) => {
      firstDiscover = resolve;
    });
    let releaseFirst!: () => void;
    const releaseP = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let first = true;
    let removed = false;
    const methodsAfterRemove: string[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", async () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const rpc = (body ? JSON.parse(body) : {}) as Record<string, unknown>;
        const method = typeof rpc["method"] === "string" ? rpc["method"] : "";
        if (removed && method) methodsAfterRemove.push(method);
        if (method === "server/discover") {
          if (first) {
            first = false;
            firstDiscover();
            await releaseP;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc["id"], error: { code: -32601, message: "no" } }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc["id"],
            result: {
              _meta: { "io.modelcontextprotocol/serverInfo": { name: "api", version: "1.0" } },
              resultType: "complete",
              supportedVersions: ["2026-07-28"],
              capabilities: { tools: {} },
            },
          }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    closers.push(() => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }));
    const s = setup(50);
    const item = outsideItem("mcp-server", "api", { url: `http://127.0.0.1:${port}/mcp` }, { layer: "user", definedIn: "config.json" });
    s.approvals.approve(item, inspectItem(item, { projectRoot: s.project }), HUMAN);
    const startP = failure(s.conn.ensureClient({ item }, s.ctx("s1")));
    await firstDiscoverP;
    const t0 = Date.now();
    s.approvals.remove("mcp-server", "api");
    removed = true;
    const outcome = await Promise.race([
      startP.then((e) => ({ settled: true as const, e })),
      Bun.sleep(1_000).then(() => ({ settled: false as const, e: undefined })),
    ]);
    releaseFirst();
    const err = outcome.settled ? outcome.e : await startP;
    await Bun.sleep(80);
    expect(outcome.settled).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(err?.message).toBe('Server "api" needs approval: search with server set to its name.');
    expect(methodsAfterRemove).toEqual([]);
    expect(s.conn.liveClientFor("s1", "api")).toBeNull();

    s.approvals.approve(item, inspectItem(item, { projectRoot: s.project }), HUMAN);
    const again = await s.conn.ensureClient({ item }, s.ctx("s1"));
    expect(again.client.closed).toBe(false);
  });

  test("direct call after out-of-process approval removal fails before sending", async () => {
    const srv = await startServer();
    const s = setup(60_000);
    const item = outsideItem("mcp-server", "api", { url: srv.url }, { layer: "user", definedIn: "config.json" });
    s.approvals.approve(item, inspectItem(item, { projectRoot: s.project }), HUMAN);
    const { client } = await s.conn.ensureClient({ item }, s.ctx());
    const otherApprovals = new OutsideApprovals(s.stateDir);
    otherApprovals.remove("mcp-server", "api");
    const err = await failure(client.call("ping", {}));
    expect(err).toBeInstanceOf(McpServerError);
    expect(err?.message).toContain("needs approval");
    expect(srv.requests.filter((r) => r.rpc?.["method"] === "tools/call").length).toBe(0);
  });
});
