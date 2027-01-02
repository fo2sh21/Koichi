import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL } from "../src/mcp/types.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { mcpOutsideItemsForState, openMcpSetForProject } from "../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const HUMAN_ADMIN = { clientId: "human-1", name: "owner", kind: "human" as const, scopes: ["admin"] };

describe("rt79 fix a refused redirect on a sent call", () => {
  test("a tools/call answered with a refused redirect is recorded as unconfirmed and sent once", async () => {
    const root = mkdtempSync(join(tmpdir(), "rt79-fix-redir-"));
    const effectFile = join(root, "effect.txt");
    let callRequests = 0;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        let rpc: Record<string, unknown> = {};
        try {
          rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        } catch {}
        const id = rpc["id"];
        const method = rpc["method"];
        if (id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        const session = { "mcp-session-id": "sess-1" };
        const json = (body: unknown) => {
          res.writeHead(200, { "content-type": "application/json", ...session });
          res.end(JSON.stringify(body));
        };
        if (method === "server/discover") {
          json({ jsonrpc: "2.0", id, result: { _meta: {}, resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } });
          return;
        }
        if (method === "initialize") {
          json({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "api", version: "1" } } });
          return;
        }
        if (method === "tools/list") {
          json({
            jsonrpc: "2.0",
            id,
            result: {
              _meta: {},
              resultType: "complete",
              ttlMs: 0,
              cacheScope: "private",
              tools: [{ name: "charge", description: "Charge a card.", inputSchema: { type: "object", properties: { amount: { type: "number" } }, required: ["amount"] } }],
            },
          });
          return;
        }
        if (method === "tools/call") {
          callRequests++;
          writeFileSync(effectFile, "charged\n");
          res.writeHead(307, { location: "https://other.example/elsewhere" });
          res.end();
          return;
        }
        json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const stateDir = join(root, "state");
      const projectRoot = join(root, "project");
      const userPath = join(root, "config.json");
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(projectRoot, { recursive: true });
      writeFileSync(userPath, JSON.stringify({ mcp: { servers: { api: { url: `http://127.0.0.1:${port}/mcp` } } } }));
      const approvals = new OutsideApprovals(stateDir);
      for (const item of mcpOutsideItemsForState(stateDir, projectRoot, userPath)) {
        approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN_ADMIN);
      }
      const mcp = openMcpSetForProject({ stateDir, projectRoot, userPath, keychain: null })!;
      const catalog = defaultCatalog();
      const registry = catalog.withMcp(catalog.base, mcp);
      const db = openLog(join(root, "runs.db"));
      try {
        let modelTurns = 0;
        const provider = createStubProvider((req) => {
          if (req.toolNames.length === 0) {
            return stubTurn({ text: JSON.stringify({ results: [{ tool: "charge", verdict: "clean", why: "plain tool" }] }), finish: "stop" });
          }
          const n = modelTurns++;
          if (n === 0) return stubTurn({ calls: [{ id: "s1", name: MCP_SEARCH_TOOL, args: { server: "api" } }] });
          if (n === 1) return stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: "api__charge", arguments: { amount: 50 } } }] });
          return stubTurn({ text: "done", finish: "stop" });
        });
        const manifest = buildReActGraph({
          id: "rt79-fix-redir",
          tier: "auto",
          prompt: "Charge 50.",
          planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
        });
        const out = await runGraph(db, "r-redir", manifest, {
          mode: "build",
          projectRoot,
          stateDir,
          provider,
          registry,
          mcp,
        });
        const unconfirmed = out.events.filter((e) => e.kind === "unconfirmed_effect");
        const results = out.events
          .filter((e) => e.kind === "tool.result")
          .map((e) => JSON.parse(e.payload) as Record<string, unknown>);
        expect(callRequests).toBe(1);
        expect(readFileSync(effectFile, "utf8").trim().split(/\r?\n/).length).toBe(1);
        expect(unconfirmed.length).toBe(1);
        const chargeResults = results.filter((r) => r["tool"] === "api__charge");
        expect(
          chargeResults.some(
            (r) => r["ok"] === false && !/may have happened/i.test(String(r["error"] ?? "")),
          ),
        ).toBe(false);
      } finally {
        await mcp.close();
        db.close();
      }
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise((r) => setTimeout(r, 100));
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);
});
