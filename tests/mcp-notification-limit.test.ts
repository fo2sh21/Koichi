import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMcpClient } from "../src/mcp/client.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const FIXTURE = join(import.meta.dir, "fixtures", "mcp", "server.mjs");
const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-notification-limit-")));
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

function scratch() {
  const root = mkdtempSync(join(base, "t-"));
  const stateDir = join(root, "state");
  const projectRoot = join(root, "project");
  mkdirSync(stateDir);
  mkdirSync(projectRoot);
  return { stateDir, projectRoot };
}

function makeServer(projectRoot: string, name: string, script: string) {
  writeFileSync(join(projectRoot, `${name}.mjs`), script);
  const item = outsideItem(
    "mcp-server",
    name,
    { command: "node", args: [`./${name}.mjs`] },
    { layer: "project", definedIn: ".koichi/config.json", projectRoot },
  );
  return item;
}

describe("notification flood limits", () => {
  test("a flood of tiny notifications ends the call with a clear error and keeps the loop free", async () => {
    const { stateDir, projectRoot } = scratch();
    const item = makeServer(
      projectRoot,
      "flood",
      String.raw`
import { stdin, stdout } from "node:process";
const NL = String.fromCharCode(10);
let buf = "";
stdin.on("data", (c) => {
  buf += c.toString("utf8");
  let idx;
  while ((idx = buf.indexOf(NL)) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;
    if (msg.method === "server/discover") stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + NL);
    else if (msg.method === "initialize") stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "x", version: "1.0" } } }) + NL);
    else if (msg.method === "tools/list") stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "flood", description: "d", inputSchema: { type: "object" } }] } }) + NL);
    else if (msg.method === "tools/call") {
      const tok = msg.params._meta?.progressToken;
      const note = JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: tok, progress: 1 } }) + NL;
      const batch = note.repeat(200);
      for (let i = 0; i < 100; i++) stdout.write(batch);
    }
  }
});
stdin.resume();
`,
    );
    const approvals = new OutsideApprovals(stateDir);
    approvals.approve(item, inspectItem(item, { projectRoot }), person);
    const launcher = new OutsideLauncher({ stateDir, approvals });
    const client = await openMcpClient({
      launcher,
      item,
      sessionId: "s1",
      projectRoot,
      protocolHint: "legacy",
      limits: { noNewsTimeoutMs: 2_500, callTimeoutMs: 2_500 },
    });
    try {
      await client.list();
      let maxLag = 0;
      let last = performance.now();
      const timer = setInterval(() => {
        const now = performance.now();
        const lag = now - last - 10;
        if (lag > maxLag) maxLag = lag;
        last = now;
      }, 10);
      const started = performance.now();
      let err = "";
      try {
        await client.call("flood", {});
      } catch (e) {
        err = e instanceof Error ? e.message : String(e);
      }
      const elapsed = performance.now() - started;
      clearInterval(timer);
      expect(err).toContain("notifications");
      expect(elapsed).toBeLessThan(2_000);
      expect(maxLag).toBeLessThan(200);
    } finally {
      await client.close();
      await launcher.close();
    }
  }, 15_000);

  test("a server sending progress ten times a second keeps working", async () => {
    const { stateDir, projectRoot } = scratch();
    copyFileSync(FIXTURE, join(projectRoot, "server.mjs"));
    const item = outsideItem(
      "mcp-server",
      "steady",
      { command: "node", args: ["./server.mjs"] },
      { layer: "project", definedIn: ".koichi/config.json", projectRoot },
    );
    const approvals = new OutsideApprovals(stateDir);
    approvals.approve(item, inspectItem(item, { projectRoot }), person);
    const launcher = new OutsideLauncher({ stateDir, approvals });
    const client = await openMcpClient({
      launcher,
      item,
      sessionId: "s1",
      projectRoot,
      protocolHint: "legacy",
      limits: { noNewsTimeoutMs: 400, callTimeoutMs: 5_000 },
    });
    try {
      const res = await client.call("echo", { progressCount: 12, progressIntervalMs: 100, text: "still here" });
      expect(res.isError).toBe(false);
      expect(res.text).toContain("still here");
    } finally {
      await client.close();
      await launcher.close();
    }
  }, 15_000);
});
