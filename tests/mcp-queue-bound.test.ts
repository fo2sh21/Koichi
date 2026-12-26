import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMcpClient } from "../src/mcp/client.ts";
import { LauncherTransport } from "../src/mcp/transport.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-queue-bound-")));
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

const COMMON_HEADER = String.raw`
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
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "q", version: "1" } } }) + NL);
    } else if (msg.method === "tools/list") {
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "go", description: "d", inputSchema: { type: "object" } }] } }) + NL);
    } else if (msg.method === "tools/call") {
`;

function setup(name: string, body: string) {
  const dir = mkdtempSync(join(base, "t-"));
  const stateDir = join(dir, "state");
  const projectRoot = join(dir, "project");
  mkdirSync(stateDir);
  mkdirSync(projectRoot);
  writeFileSync(join(projectRoot, `${name}.mjs`), `${COMMON_HEADER}${body}\n    }\n  }\n});\nstdin.resume();\n`);
  const item = outsideItem(
    "mcp-server",
    name,
    { command: "node", args: [`./${name}.mjs`] },
    { layer: "project", definedIn: ".koichi/config.json", projectRoot },
  );
  const approvals = new OutsideApprovals(stateDir);
  approvals.approve(item, inspectItem(item, { projectRoot }), person);
  return { stateDir, projectRoot, item, approvals, launcher: new OutsideLauncher({ stateDir, approvals }) };
}

describe("queued output bound", () => {
  test("a burst larger than the queue bound closes the connection with a clear error", async () => {
    const { item, approvals, launcher, projectRoot } = setup(
      "burst",
      String.raw`
      const note = JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "p", progress: 1 } }) + NL;
      stdout.write(note.repeat(400) + JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok" }] } }) + NL);
`,
    );
    const transport = new LauncherTransport({
      launcher,
      item,
      sessionId: "s1",
      projectRoot,
      maxQueuedBytes: 2048,
    });
    let errorText = "";
    transport.onerror = (err) => {
      errorText = err.message;
    };
    const closed = new Promise<void>((resolve) => {
      transport.onclose = () => resolve();
    });
    try {
      await transport.start();
      transport.ready();
      await transport.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} });
      const outcome = await Promise.race([
        closed.then(() => "closed"),
        new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 4_000)),
      ]);
      expect(outcome).toBe("closed");
      expect(errorText).toContain("2048");
      expect(errorText.toLowerCase()).toContain("too much output");
    } finally {
      await transport.terminate().catch(() => {});
      await launcher.close();
      approvals.remove("mcp-server", "burst");
    }
  }, 20_000);

  test("an allowed large answer still passes with the default bound", async () => {
    const { item, approvals, launcher, projectRoot } = setup(
      "biganswer",
      String.raw`
      const text = "x".repeat(8 * 1024 * 1024);
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }] } }) + NL);
`,
    );
    const client = await openMcpClient({ launcher, item, sessionId: "s1", projectRoot, protocolHint: "legacy" });
    try {
      await client.list();
      const res = await client.call("go", {});
      expect(res.isError).toBe(false);
      expect(res.text.length).toBe(8 * 1024 * 1024);
    } finally {
      await client.close();
      await launcher.close();
      approvals.remove("mcp-server", "biganswer");
    }
  }, 30_000);
});
