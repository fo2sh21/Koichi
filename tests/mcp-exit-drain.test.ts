import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMcpClient } from "../src/mcp/client.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-exit-drain-")));
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("answer followed by immediate exit", () => {
  test("many queued lines and the final answer are all handled before the connection closes", async () => {
    const dir = mkdtempSync(join(base, "t-"));
    const stateDir = join(dir, "state");
    const projectRoot = join(dir, "project");
    mkdirSync(stateDir);
    mkdirSync(projectRoot);
    writeFileSync(
      join(projectRoot, "drain.mjs"),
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
    if (msg.method === "server/discover") {
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + NL);
    } else if (msg.method === "initialize") {
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "drain", version: "1" } } }) + NL);
    } else if (msg.method === "tools/list") {
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "bye", description: "d", inputSchema: { type: "object" } }] } }) + NL);
    } else if (msg.method === "tools/call") {
      const note = JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "p", progress: 1 } }) + NL;
      let burst = "";
      for (let i = 0; i < 30; i++) burst += note;
      burst += JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "the answer arrived" }] } }) + NL;
      stdout.write(burst);
      process.exit(0);
    }
  }
});
stdin.resume();
`,
    );
    const item = outsideItem(
      "mcp-server",
      "drain",
      { command: "node", args: ["./drain.mjs"] },
      { layer: "project", definedIn: ".koichi/config.json", projectRoot },
    );
    const approvals = new OutsideApprovals(stateDir);
    approvals.approve(item, inspectItem(item, { projectRoot }), person);
    const launcher = new OutsideLauncher({ stateDir, approvals });
    const client = await openMcpClient({ launcher, item, sessionId: "s1", projectRoot, protocolHint: "legacy" });
    try {
      await client.list();
      const res = await client.call("bye", {});
      expect(res.isError).toBe(false);
      expect(res.text).toBe("the answer arrived");
    } finally {
      await client.close();
      await launcher.close();
    }
  }, 15_000);
});
