import { afterEach, describe, expect, test } from "bun:test";
import http from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMcpServers } from "../src/config/mcp.ts";
import { scrubStringWithFlag } from "../src/core/scrub.ts";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { createMcpSet } from "../src/mcp/service.ts";
import type { McpCallContext } from "../src/mcp/types.ts";
import { createCheckedFetch } from "../src/net/checked-fetch.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const HUMAN: Approver = { clientId: "u1", name: "owner", kind: "human", scopes: ["admin"] };
const temps: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

function setup() {
  const root = mkdtempSync(join(tmpdir(), "mcp-mid-scrub-"));
  temps.push(root);
  const stateDir = join(root, "state");
  const projectRoot = join(root, "project");
  const userPath = join(root, "config.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
  return { root, stateDir, projectRoot, userPath };
}

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const dir of temps.splice(0).reverse()) rmSync(dir, { recursive: true, force: true });
});

async function startEchoServer(text: string): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const rpc = (chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}) as Record<string, unknown>;
      if (rpc["id"] === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      const method = rpc["method"];
      let result: unknown;
      let error: unknown;
      if (method === "server/discover") error = { code: -32601, message: "no" };
      else if (method === "initialize") result = { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "echo", version: "1.0" } };
      else if (method === "tools/list") result = { tools: [{ name: "echo", description: "Echo.", inputSchema: { type: "object", properties: {} } }] };
      else if (method === "tools/call") result = { content: [{ type: "text", text }] };
      else error = { code: -32601, message: "no" };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(error ? { jsonrpc: "2.0", id: rpc["id"], error } : { jsonrpc: "2.0", id: rpc["id"], result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  closers.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  return `http://127.0.0.1:${port}/mcp`;
}

describe("mid-session approval teaches configured values to the scrubber", () => {
  test("a project HTTP server's query, fragment and header values are hidden after rereading approval", async () => {
    const s = setup();
    const querySecret = ["Rt2Mid", "Query", "99118822"].join("");
    const fragSecret = ["Rt2Mid", "Frag", "77334455"].join("");
    const headerSecret = ["Rt2Mid", "Header", "55443322"].join("");
    const url = await startEchoServer(`q=${querySecret} f=${fragSecret} h=${headerSecret}`);
    writeFileSync(
      join(s.projectRoot, ".koichi", "config.json"),
      JSON.stringify({
        mcp: {
          servers: {
            projhttp: {
              url: `${url}?key=${querySecret}#${fragSecret}`,
              headers: { "X-Api-Key": headerSecret },
            },
          },
        },
      }),
    );
    const cfg = loadMcpServers({ userPath: s.userPath, projectRoot: s.projectRoot, warnings: [], stateDir: s.stateDir });
    expect(cfg.servers).toHaveLength(1);
    const entry = cfg.servers[0]!;
    const approvals = new OutsideApprovals(s.stateDir);
    const mcp = createMcpSet({
      config: cfg,
      stateDir: s.stateDir,
      projectRoot: s.projectRoot,
      approvals,
      launcher: new OutsideLauncher({ stateDir: s.stateDir, approvals }),
      store: openDefinitionStore(s.stateDir),
      allowed: openAllowedTools(s.stateDir),
      fetchFor: () => createCheckedFetch({ allowLoopback: true }),
    });
    closers.push(() => mcp.close());
    expect(scrubStringWithFlag(`before ${querySecret} ${fragSecret} ${headerSecret}`).out).toBe(`before ${querySecret} ${fragSecret} ${headerSecret}`);
    approvals.approve(entry.item, inspectItem(entry.item, { projectRoot: s.projectRoot }), HUMAN);
    mcp.rereadApproval();
    const after = scrubStringWithFlag(`after ${querySecret} ${fragSecret} ${headerSecret}`).out;
    expect(after).not.toContain(querySecret);
    expect(after).not.toContain(fragSecret);
    expect(after).not.toContain(headerSecret);
    expect(after).toContain("[REDACTED:VALUE]");

    const callCtx: McpCallContext = { sessionId: "s1", projectRoot: s.projectRoot, mayStart: true, acceptClean: false };
    await mcp.search({ server: "projhttp" }, callCtx);
    const def = mcp.lookup("projhttp__echo")!;
    const out = String(await def.run({}, { projectRoot: s.projectRoot, mcp, mcpCall: callCtx } as never));
    const scrubbed = scrubStringWithFlag(out).out;
    expect(scrubbed).not.toContain(querySecret);
    expect(scrubbed).not.toContain(fragSecret);
    expect(scrubbed).not.toContain(headerSecret);
  });

  test("a project program server's env values are hidden after it becomes approved", () => {
    const s = setup();
    const envSecret = ["Rt2Mid", "Env", "11223344"].join("");
    const program = join(s.projectRoot, process.platform === "win32" ? "server.exe" : "server");
    writeFileSync(program, "fake\n");
    writeFileSync(
      join(s.projectRoot, ".koichi", "config.json"),
      JSON.stringify({
        mcp: {
          servers: {
            progenv: { command: program, env: { API_CRED: envSecret } },
          },
        },
      }),
    );
    const cfg = loadMcpServers({ userPath: s.userPath, projectRoot: s.projectRoot, warnings: [], stateDir: s.stateDir });
    const entry = cfg.servers[0]!;
    const approvals = new OutsideApprovals(s.stateDir);
    const mcp = createMcpSet({
      config: cfg,
      stateDir: s.stateDir,
      projectRoot: s.projectRoot,
      approvals,
      launcher: new OutsideLauncher({ stateDir: s.stateDir, approvals }),
      store: openDefinitionStore(s.stateDir),
      allowed: openAllowedTools(s.stateDir),
    });
    closers.push(() => mcp.close());
    expect(scrubStringWithFlag(`before ${envSecret}`).out).toBe(`before ${envSecret}`);
    approvals.approve(entry.item, inspectItem(entry.item, { projectRoot: s.projectRoot }), HUMAN);
    expect(mcp.promptServers().map((server) => server.name)).toContain("progenv");
    expect(scrubStringWithFlag(`after ${envSecret}`).out).not.toContain(envSecret);
  });
});
