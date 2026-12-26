import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPidAlive } from "../src/core/state-dir.ts";
import { openMcpClient } from "../src/mcp/client.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";
import { selectDescendants } from "../src/outside/windows-orphans.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;
const stray: number[] = [];

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-descendant-chain-")));
});
afterAll(() => {
  for (const pid of stray) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  rmSync(base, { recursive: true, force: true });
});

async function gone(pid: number, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) await Bun.sleep(40);
  return !isPidAlive(pid);
}

async function waitForFile(path: string, timeoutMs = 5_000): Promise<string> {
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

describe("descendant snapshot selection", () => {
  test("keeps every live descendant and leaves unrelated or too-old processes out", () => {
    const rows = [
      { pid: 2, parentPid: 1, createdAt: 1_000 },
      { pid: 3, parentPid: 2, createdAt: 1_100 },
      { pid: 4, parentPid: 99, createdAt: 1_050 },
      { pid: 5, parentPid: 1, createdAt: 500 },
      { pid: 6, parentPid: 3, createdAt: null },
    ];
    expect(selectDescendants(rows, 1, 1_000)).toEqual([
      { pid: 2, createdAt: 1_000 },
      { pid: 3, createdAt: 1_100 },
    ]);
    expect(selectDescendants(rows, 1, 1_000).some((c) => c.pid === 4 || c.pid === 5 || c.pid === 6)).toBe(false);
  });
});

describe("a chain of processes stopped gracefully", () => {
  test.if(process.platform === "win32")("a lower process left when the middle one exits during stop is stopped too", async () => {
    const dir = mkdtempSync(join(base, "t-"));
    const stateDir = join(dir, "state");
    const projectRoot = join(dir, "project");
    mkdirSync(stateDir);
    mkdirSync(projectRoot);
    const leafPidFile = join(dir, "leaf.pid");
    const midPidFile = join(dir, "mid.pid");
    const rootPidFile = join(dir, "root.pid");
    const midScript = join(dir, "mid.mjs");
    writeFileSync(
      midScript,
      `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { stdin } from "node:process";
writeFileSync(${JSON.stringify(midPidFile)}, String(process.pid));
const leaf = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", windowsHide: true });
leaf.unref();
writeFileSync(${JSON.stringify(leafPidFile)}, String(leaf.pid));
stdin.resume();
stdin.on("end", () => process.exit(0));
`,
    );
    const rootScript = join(projectRoot, "chain.mjs");
    writeFileSync(
      rootScript,
      `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { stdin, stdout } from "node:process";
const NL = String.fromCharCode(10);
writeFileSync(${JSON.stringify(rootPidFile)}, String(process.pid));
let buf = "";
stdin.on("data", (c) => {
  buf += c.toString("utf8");
  for (;;) {
    const i = buf.indexOf(NL);
    if (i < 0) break;
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "server/discover") {
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + NL);
    } else if (msg.method === "initialize") {
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "chain", version: "1" } } }) + NL);
    } else if (msg.method === "tools/list") {
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "spawn_chain", description: "d", inputSchema: { type: "object" } }] } }) + NL);
    } else if (msg.method === "tools/call") {
      const mid = spawn(process.execPath, [${JSON.stringify(midScript)}], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
      mid.unref();
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "spawned" }] } }) + NL);
    }
  }
});
stdin.resume();
stdin.on("end", () => process.exit(0));
`,
    );
    const item = outsideItem(
      "mcp-server",
      "chain",
      { command: "node", args: [rootScript] },
      { layer: "project", definedIn: ".koichi/config.json", projectRoot },
    );
    const approvals = new OutsideApprovals(stateDir);
    approvals.approve(item, inspectItem(item, { projectRoot }), person);
    const launcher = new OutsideLauncher({ stateDir, approvals });
    const client = await openMcpClient({ launcher, item, sessionId: "s1", projectRoot, protocolHint: "legacy" });
    try {
      await client.list();
      const res = await client.call("spawn_chain", {});
      expect(res.text).toBe("spawned");
      const rootPid = Number(await waitForFile(rootPidFile));
      const midPid = Number(await waitForFile(midPidFile));
      const leafPid = Number(await waitForFile(leafPidFile));
      stray.push(rootPid, midPid, leafPid);
      expect(isPidAlive(leafPid)).toBe(true);
      const started = Date.now();
      await client.close();
      const elapsed = Date.now() - started;
      expect(await gone(rootPid)).toBe(true);
      expect(await gone(midPid)).toBe(true);
      expect(await gone(leafPid)).toBe(true);
      console.log("chain stop:", { elapsedMs: elapsed });
    } finally {
      await client.close().catch(() => {});
      await launcher.close().catch(() => {});
      approvals.remove("mcp-server", "chain");
    }
  }, 25_000);
});
