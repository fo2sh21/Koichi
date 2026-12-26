import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JSONRPCMessage } from "@modelcontextprotocol/client";
import { openMcpClient } from "../src/mcp/client.ts";
import { LauncherTransport } from "../src/mcp/transport.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-notification-shedding-")));
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

const HEADER = String.raw`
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
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "n", version: "1" } } }) + NL);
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
  writeFileSync(join(projectRoot, `${name}.mjs`), `${HEADER}${body}\n    }\n  }\n});\nstdin.resume();\n`);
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

function waitForMessage(listeners: Array<(m: JSONRPCMessage) => void>, match: (m: JSONRPCMessage) => boolean, timeoutMs = 5_000): Promise<JSONRPCMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for message")), timeoutMs);
    listeners.push((m) => {
      if (!match(m)) return;
      clearTimeout(timer);
      resolve(m);
    });
  });
}

describe("notification shedding under load", () => {
  test("a burst of 2000 progress notes keeps the call working and lets some news through", async () => {
    const { item, approvals, launcher, projectRoot } = setup(
      "burst",
      String.raw`
      const note = JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "p", progress: 1 } }) + NL;
      stdout.write(note.repeat(2_000) + JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "answer-" + msg.id }] } }) + NL);
`,
    );
    const transport = new LauncherTransport({ launcher, item, sessionId: "s1", projectRoot });
    let progress = 0;
    const listeners: Array<(m: JSONRPCMessage) => void> = [];
    transport.onmessage = (m) => {
      if ((m as unknown as Record<string, unknown>)["method"] === "notifications/progress") progress++;
      for (const listener of [...listeners]) listener(m);
    };
    try {
      await transport.start();
      transport.ready();
      const first = waitForMessage(listeners, (m) => (m as unknown as Record<string, unknown>)["id"] === 1);
      await transport.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "go", arguments: {} } });
      const answer1 = (await first) as unknown as Record<string, unknown>;
      expect(JSON.stringify(answer1["result"])).toContain("answer-1");
      expect(progress).toBeGreaterThanOrEqual(1);
      expect(progress).toBeLessThanOrEqual(201);
      expect(transport.closed).toBe(false);

      const second = waitForMessage(listeners, (m) => (m as unknown as Record<string, unknown>)["id"] === 2);
      await transport.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "go", arguments: {} } });
      const answer2 = (await second) as unknown as Record<string, unknown>;
      expect(JSON.stringify(answer2["result"])).toContain("answer-2");
    } finally {
      await transport.close().catch(() => {});
      approvals.remove("mcp-server", "burst");
      await launcher.close();
    }
  }, 20_000);

  test("other notifications are never dropped in a burst", async () => {
    const { item, approvals, launcher, projectRoot } = setup(
      "others",
      String.raw`
      const note = JSON.stringify({ jsonrpc: "2.0", method: "notifications/resources/list_changed" }) + NL;
      stdout.write(note.repeat(300) + JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok" }] } }) + NL);
`,
    );
    const transport = new LauncherTransport({ launcher, item, sessionId: "s1", projectRoot });
    let changed = 0;
    const listeners: Array<(m: JSONRPCMessage) => void> = [];
    transport.onmessage = (m) => {
      if ((m as unknown as Record<string, unknown>)["method"] === "notifications/resources/list_changed") changed++;
      for (const listener of [...listeners]) listener(m);
    };
    try {
      await transport.start();
      transport.ready();
      const answer = waitForMessage(listeners, (m) => (m as unknown as Record<string, unknown>)["id"] === 7);
      await transport.send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "go", arguments: {} } });
      await answer;
      expect(changed).toBe(300);
      expect(transport.closed).toBe(false);
    } finally {
      await transport.close().catch(() => {});
      approvals.remove("mcp-server", "others");
      await launcher.close();
    }
  }, 20_000);

  test("one passed progress note per second keeps a long noisy call alive", async () => {
    const { item, approvals, launcher, projectRoot } = setup(
      "news",
      String.raw`
      const token = msg.params && msg.params._meta ? msg.params._meta.progressToken : undefined;
      const note = JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: 1 } }) + NL;
      let rounds = 0;
      const timer = setInterval(() => {
        rounds++;
        if (rounds >= 20) {
          clearInterval(timer);
          stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "still alive" }] } }) + NL);
          return;
        }
        stdout.write(note.repeat(600));
      }, 100);
`,
    );
    const client = await openMcpClient({
      launcher,
      item,
      sessionId: "s1",
      projectRoot,
      protocolHint: "legacy",
      limits: { noNewsTimeoutMs: 1_500, callTimeoutMs: 8_000 },
    });
    try {
      await client.list();
      const res = await client.call("go", {});
      expect(res.isError).toBe(false);
      expect(res.text).toBe("still alive");
    } finally {
      await client.close().catch(() => {});
      approvals.remove("mcp-server", "news");
      await launcher.close();
    }
  }, 25_000);

  test("more than 100000 notifications for one call end only that call with a clear error and stay responsive", async () => {
    const { item, approvals, launcher, projectRoot } = setup(
      "percall",
      String.raw`
      const token = msg.params && msg.params._meta ? msg.params._meta.progressToken : "p";
      const note = JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: 1 } }) + NL;
      const batch = note.repeat(9_999);
      let sent = 0;
      const timer = setInterval(() => {
        sent++;
        if (sent > 14) { clearInterval(timer); return; }
        stdout.write(batch);
      }, 1_050);
`,
    );
    const client = await openMcpClient({ launcher, item, sessionId: "s1", projectRoot, protocolHint: "legacy" });
    let maxLag = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      const lag = now - last - 10;
      if (lag > maxLag) maxLag = lag;
      last = now;
    }, 10);
    try {
      await client.list();
      const started = performance.now();
      let errorText = "";
      try {
        await client.call("go", {});
      } catch (err) {
        errorText = err instanceof Error ? err.message : String(err);
      }
      const elapsed = performance.now() - started;
      clearInterval(timer);
      console.log("per-call limit:", { elapsed: Math.round(elapsed), maxLag: Math.round(maxLag), errorText });
      expect(errorText).toContain("100000");
      expect(errorText).toContain("one call");
      expect(maxLag).toBeLessThan(150);
      expect(client.closed).toBe(true);
    } finally {
      clearInterval(timer);
      await client.close().catch(() => {});
      approvals.remove("mcp-server", "percall");
      await launcher.close();
    }
  }, 40_000);
});
