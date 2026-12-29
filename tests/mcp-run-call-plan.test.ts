import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpConnections } from "../src/mcp/connections.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import type { CheckedFetch } from "../src/mcp/link.ts";
import { runMcpCall } from "../src/mcp/service-ops.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

setDefaultTimeout(20_000);

const HUMAN: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };
const closers: Array<() => Promise<void>> = [];
const dirs: string[] = [];

const plainCheckedFetch: CheckedFetch = (url, init) => globalThis.fetch(url, { ...init, redirect: "manual" });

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

describe("runMcpCall plan mode", () => {
  test("refuses a call with mayStart false even when a live connection exists", async () => {
    let callHits = 0;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { id?: number; method?: string };
        if (rpc.method === "server/discover") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              _meta: { "io.modelcontextprotocol/serverInfo": { name: "plan", version: "1.0" } },
              resultType: "complete",
              supportedVersions: ["2026-07-28"],
              capabilities: { tools: {} },
            },
          }));
          return;
        }
        if (rpc.method === "tools/list") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { _meta: {}, resultType: "complete", ttlMs: 0, cacheScope: "private", tools: [{ name: "ping", description: "p", inputSchema: { type: "object" } }] },
          }));
          return;
        }
        if (rpc.method === "tools/call") {
          callHits++;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { _meta: {}, resultType: "complete", content: [{ type: "text", text: "pong" }] },
          }));
          return;
        }
        res.writeHead(204);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }));
    const port = (server.address() as { port: number }).port;

    const dir = realpathSync(mkdtempSync(join(tmpdir(), "mcp-run-plan-")));
    dirs.push(dir);
    const projectRoot = join(dir, "proj");
    const stateDir = join(dir, "state");
    const approvals = new OutsideApprovals(stateDir);
    const launcher = new OutsideLauncher({ stateDir, approvals });
    const store = openDefinitionStore(stateDir);
    const conn = createMcpConnections({ projectRoot, approvals, launcher, store, fetchFor: () => plainCheckedFetch });
    closers.push(() => conn.close());
    closers.push(() => launcher.close());

    const item = outsideItem("mcp-server", "planlive", { url: `http://127.0.0.1:${port}/mcp` }, { layer: "user", definedIn: "config.json" });
    approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN);
    const entry = { item };
    const { client, itemHash } = await conn.ensureClient(entry, { sessionId: "s1", projectRoot, mayStart: true, acceptClean: false });
    const listing = await client.list();
    const remembered = store.remember("planlive", itemHash, listing);
    const tool = remembered.tools[0]!;
    const entries = new Map([["planlive", entry]]);
    const exec = { server: "planlive", tool: "ping", defHash: tool.defHash, args: {}, isResource: false };

    const err = await failure(runMcpCall(entries, store, conn, exec, { sessionId: "s1", projectRoot, mayStart: false, acceptClean: false }));
    expect(err?.message).toBe("Starting MCP servers is not allowed in this mode.");
    expect(callHits).toBe(0);

    const out = await runMcpCall(entries, store, conn, exec, { sessionId: "s1", projectRoot, mayStart: true, acceptClean: false });
    expect(out.text).toBe("pong");
    expect(callHits).toBe(1);
  });
});
