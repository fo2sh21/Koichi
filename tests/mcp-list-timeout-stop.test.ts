import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPidAlive } from "../src/core/state-dir.ts";
import { openMcpClient } from "../src/mcp/client.ts";
import { McpConnectionLost, McpServerError } from "../src/mcp/types.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-list-timeout-")));
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

async function gone(pid: number, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) await Bun.sleep(30);
  return !isPidAlive(pid);
}

async function waitForFile(path: string, timeoutMs = 4_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (existsSync(path)) {
        const text = readFileSync(path, "utf8").trim();
        if (text.length > 0) return text;
      }
    } catch {}
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${path}`);
}

function setup(name: string, body: (paths: { dir: string; projectRoot: string }) => string) {
  const dir = mkdtempSync(join(base, "t-"));
  const stateDir = join(dir, "state");
  const projectRoot = join(dir, "project");
  mkdirSync(stateDir);
  mkdirSync(projectRoot);
  const scriptPath = join(projectRoot, `${name}.mjs`);
  writeFileSync(scriptPath, body({ dir, projectRoot }));
  const item = outsideItem(
    "mcp-server",
    name,
    { command: "node", args: [scriptPath] },
    { layer: "project", definedIn: ".koichi/config.json", projectRoot },
  );
  const approvals = new OutsideApprovals(stateDir);
  approvals.approve(item, inspectItem(item, { projectRoot }), person);
  const launcher = new OutsideLauncher({ stateDir, approvals });
  return { dir, stateDir, projectRoot, item, approvals, launcher };
}

describe("list failures", () => {
  test("a list timeout stops the server tree and closes the client", async () => {
    const { dir, projectRoot, item, approvals, launcher } = setup(
      "listhang",
      ({ dir: testDir }) => String.raw`
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { stdin, stdout } from "node:process";
const dir = ${JSON.stringify(testDir)};
writeFileSync(dir + "/srv.pid", String(process.pid));
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true });
writeFileSync(dir + "/child.pid", String(child.pid));
let buf = "";
stdin.on("data", (c) => {
  buf += c.toString("utf8");
  for (;;) {
    const i = buf.indexOf("\n");
    if (i < 0) break;
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "server/discover") {
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\n");
    } else if (msg.method === "initialize") {
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "listhang", version: "1" } } }) + "\n");
    }
  }
});
stdin.resume();
`,
    );
    const client = await openMcpClient({
      launcher,
      item,
      sessionId: "s1",
      projectRoot,
      protocolHint: "legacy",
      limits: { listTimeoutMs: 500, handshakeTimeoutMs: 3_000, probeTimeoutMs: 200 },
    });
    const pid = Number(await waitForFile(join(dir, "srv.pid")));
    const childPid = Number(await waitForFile(join(dir, "child.pid")));
    let caught: unknown = null;
    try {
      await client.list();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpConnectionLost);
    expect(client.closed).toBe(true);
    expect(await gone(pid)).toBe(true);
    expect(await gone(childPid)).toBe(true);
    await client.close().catch(() => {});
    await launcher.close();
    approvals.remove("mcp-server", "listhang");
  }, 20_000);

  test("a normal error answer to list leaves the server open for the next request", async () => {
    const { projectRoot, item, approvals, launcher } = setup(
      "listerr",
      () => String.raw`
import { stdin, stdout } from "node:process";
let buf = "";
let lists = 0;
stdin.on("data", (c) => {
  buf += c.toString("utf8");
  for (;;) {
    const i = buf.indexOf("\n");
    if (i < 0) break;
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "server/discover") {
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\n");
    } else if (msg.method === "initialize") {
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "listerr", version: "1" } } }) + "\n");
    } else if (msg.method === "tools/list") {
      lists++;
      if (lists === 1) {
        stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "list refused" } }) + "\n");
      } else {
        stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", description: "d", inputSchema: { type: "object" } }] } }) + "\n");
      }
    }
  }
});
stdin.resume();
`,
    );
    const client = await openMcpClient({
      launcher,
      item,
      sessionId: "s1",
      projectRoot,
      protocolHint: "legacy",
      limits: { listTimeoutMs: 1_500, handshakeTimeoutMs: 3_000, probeTimeoutMs: 200 },
    });
    try {
      let caught: unknown = null;
      try {
        await client.list();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(McpServerError);
      expect(client.closed).toBe(false);
      const listing = await client.list();
      expect(listing.tools.map((t) => t.name)).toEqual(["echo"]);
    } finally {
      await client.close();
      await launcher.close();
      approvals.remove("mcp-server", "listerr");
    }
  }, 20_000);
});
