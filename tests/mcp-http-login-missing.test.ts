import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import http from "node:http";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markMcpCallCannotAsk } from "../src/mcp/call-context.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import type { KeychainStore } from "../src/mcp/link.ts";
import { openMcpSetForProject } from "../src/runtime/mcp-home.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { loadMcpConfigForProject } from "../src/runtime/mcp-home.ts";

setDefaultTimeout(20_000);

const HUMAN: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };
const closers: Array<() => Promise<void>> = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function emptyKeychain(): KeychainStore {
  return {
    get: async () => null,
    set: async () => {},
    delete: async () => false,
  };
}

async function startServer(protectedServer: boolean) {
  let requests = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      requests++;
      if (protectedServer || req.method === "GET") {
        res.writeHead(protectedServer ? 401 : 405, { "content-type": "application/json" });
        res.end(protectedServer ? JSON.stringify({ error: "unauthorized" }) : "");
        return;
      }
      let rpc: Record<string, unknown> | undefined;
      try {
        rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {}
      const method = rpc?.["method"];
      const send = (result: unknown) => {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc?.["id"], result }));
      };
      if (method === "server/discover") {
        send({
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "good", version: "1.0" } },
          resultType: "complete",
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} },
        });
      } else if (method === "tools/list") {
        send({
          _meta: {},
          resultType: "complete",
          ttlMs: 0,
          cacheScope: "private",
          tools: [{ name: "hello", description: "Say hello.", inputSchema: { type: "object", properties: {} } }],
        });
      } else if (method === "resources/list") {
        send({ _meta: {}, resultType: "complete", ttlMs: 0, cacheScope: "private", resources: [] });
      } else if (method === "resources/templates/list") {
        send({ _meta: {}, resultType: "complete", ttlMs: 0, cacheScope: "private", resourceTemplates: [] });
      } else if (method === "tools/call") {
        send({ _meta: {}, resultType: "complete", content: [{ type: "text", text: "hello back" }] });
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  closers.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  return { url: `http://127.0.0.1:${port}/mcp`, requests: () => requests };
}

function setup(servers: Record<string, { url: string }>, keychain: KeychainStore) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-http-needs-login-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const userConfig = join(base, "config.json");
  writeFileSync(
    userConfig,
    JSON.stringify({
      mcp: {
        servers: Object.fromEntries(
          Object.entries(servers).map(([name, s]) => [name, { url: s.url }]),
        ),
      },
    }),
  );
  const warnings: string[] = [];
  const config = loadMcpConfigForProject(stateDir, projectRoot, { userPath: userConfig, warnings });
  const approvals = new OutsideApprovals(stateDir);
  for (const entry of config.servers) {
    approvals.approve(entry.item, inspectItem(entry.item, { projectRoot }), HUMAN);
  }
  return { stateDir, projectRoot, userConfig, config, approvals };
}

describe("a run that meets a server needing login", () => {
  test("attended search and call tell the model the login command and warn the person once", async () => {
    const needs = await startServer(true);
    const good = await startServer(false);
    const env = setup({ needs: { url: needs.url }, good: { url: good.url } }, emptyKeychain());
    const mcp = openMcpSetForProject({
      stateDir: env.stateDir,
      projectRoot: env.projectRoot,
      userPath: env.userConfig,
      keychain: emptyKeychain(),
    })!;
    closers.push(() => mcp.close());
    const ctx = { sessionId: "s1", projectRoot: env.projectRoot, mayStart: true, acceptClean: false };
    try {
      const all = await mcp.search({ query: "hello" }, ctx);
      expect(all).toContain("good__hello");
      expect(all).toContain('Server "needs" needs you to log in: run "koichi mcp login needs".');
      const filtered = await mcp.search({ server: "needs" }, ctx);
      expect(filtered).toBe('Server "needs" needs you to log in: run "koichi mcp login needs".');
      const loginWarnings = mcp.warnings().filter((w) => w.includes('koichi mcp login needs'));
      expect(loginWarnings).toHaveLength(1);

      const goodCall = await mcp.lookup("good__hello")!.run({}, { projectRoot: env.projectRoot, mcp, mcpCall: ctx });
      expect(String(goodCall)).toBe("hello back");

      const needsEntry = env.config.servers.find((entry) => entry.item.name === "needs")!;
      const hash = inspectItem(needsEntry.item, { projectRoot: env.projectRoot }).hash;
      openDefinitionStore(env.stateDir).remember("needs", hash, {
        protocol: "2026-07-28",
        tools: [{ name: "ping", description: "Ping.", inputSchema: { type: "object", properties: {} } }],
        resources: [],
      });
      const callResult = await mcp.lookup("needs__ping")!.run({}, { projectRoot: env.projectRoot, mcp, mcpCall: ctx });
      expect(String(callResult)).toBe('Server "needs" needs you to log in: run "koichi mcp login needs".');
      expect(mcp.warnings().filter((w) => w.includes('koichi mcp login needs'))).toHaveLength(1);
    } finally {
      await mcp.close();
    }
  });

  test("the newest login wording replaces the older one and clears after the server answers", async () => {
    let open = false;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (!open) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        let rpc: Record<string, unknown> | undefined;
        try {
          rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        } catch {}
        const method = rpc?.["method"];
        const send = (result: unknown) => {
          res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc?.["id"], result }));
        };
        if (method === "server/discover") {
          send({
            _meta: { "io.modelcontextprotocol/serverInfo": { name: "toggle", version: "1.0" } },
            resultType: "complete",
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {} },
          });
        } else if (method === "tools/list") {
          send({
            _meta: {},
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "private",
            tools: [{ name: "hello", description: "Say hello.", inputSchema: { type: "object", properties: {} } }],
          });
        } else if (method === "resources/list") {
          send({ _meta: {}, resultType: "complete", ttlMs: 0, cacheScope: "private", resources: [] });
        } else if (method === "resources/templates/list") {
          send({ _meta: {}, resultType: "complete", ttlMs: 0, cacheScope: "private", resourceTemplates: [] });
        } else {
          res.writeHead(404);
          res.end();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    closers.push(() => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }));
    const env = setup({ needs: { url: `http://127.0.0.1:${port}/mcp` } }, emptyKeychain());
    const mcp = openMcpSetForProject({
      stateDir: env.stateDir,
      projectRoot: env.projectRoot,
      userPath: env.userConfig,
      keychain: emptyKeychain(),
    })!;
    closers.push(() => mcp.close());
    const unattended = markMcpCallCannotAsk({ sessionId: "s1", projectRoot: env.projectRoot, mayStart: true, acceptClean: false });
    const attended = { sessionId: "s2", projectRoot: env.projectRoot, mayStart: true, acceptClean: false };
    const skipped = await mcp.search({ server: "needs" }, unattended);
    expect(skipped).toContain("was skipped because it needs a login");
    expect(mcp.warnings()).toContain('Server "needs" was skipped because it needs a login; run "koichi mcp login needs".');
    const newer = await mcp.search({ server: "needs" }, attended);
    expect(newer).toBe('Server "needs" needs you to log in: run "koichi mcp login needs".');
    expect(mcp.warnings()).toEqual(['Server "needs" needs you to log in: run "koichi mcp login needs".']);
    open = true;
    const listed = await mcp.search({ server: "needs" }, attended);
    expect(listed).toContain("needs__hello");
    expect(mcp.warnings()).toEqual([]);
  });

  test("unattended search skips the server with a warning once per run and the run still succeeds", async () => {
    const needs = await startServer(true);
    const good = await startServer(false);
    const env = setup({ needs: { url: needs.url }, good: { url: good.url } }, emptyKeychain());
    const mcp = openMcpSetForProject({
      stateDir: env.stateDir,
      projectRoot: env.projectRoot,
      userPath: env.userConfig,
      keychain: emptyKeychain(),
    })!;
    closers.push(() => mcp.close());
    const ctx = markMcpCallCannotAsk({ sessionId: "s2", projectRoot: env.projectRoot, mayStart: true, acceptClean: false });
    try {
      const first = await mcp.search({ query: "hello" }, ctx);
      expect(first).toContain("good__hello");
      expect(first).toContain('Server "needs" was skipped because it needs a login; run "koichi mcp login needs".');
      const again = await mcp.search({ query: "hello" }, ctx);
      expect(again).toContain("good__hello");
      expect(mcp.warnings().filter((w) => w.includes("needs")).length).toBe(1);
    } finally {
      await mcp.close();
    }
  });
});
