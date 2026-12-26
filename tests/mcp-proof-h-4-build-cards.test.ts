import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connectLocal, type DaemonClient } from "../src/client/index.ts";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const SERVER_FIXTURE = resolve(import.meta.dir, "fixtures/mcp/server.mjs");
const INFO = { name: "test", version: "0", kind: "human" } as const;

const dirs: string[] = [];
const prevUserConfig = process.env[USER_CONFIG_ENV];
const prevLogPath = process.env["PROOF_H4_LOG"];

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

function readCalls(logFile: string): Array<{ method: string; params?: { name?: string; arguments?: Record<string, unknown> } }> {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { method: string; params?: { name?: string; arguments?: Record<string, unknown> } })
    .filter((msg) => msg.method === "tools/call");
}

async function waitForEvent(
  feed: AsyncIterator<{ method: string; params: unknown }>,
  sessionId: string,
  pred: (item: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const { value, done } = await feed.next();
    if (done) throw new Error("event stream ended early");
    if (value.method !== "event") continue;
    const p = value.params as { sessionId?: string; item?: Record<string, unknown> };
    if (p.sessionId === sessionId && p.item && pred(p.item)) return p.item;
  }
  throw new Error("timed out waiting for event");
}

function sequenceProvider(steps: Array<{ name: string; args: Record<string, unknown> }>): Provider {
  let i = 0;
  return {
    id: "fake",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    send(req) {
      if (req.toolNames.length === 0) {
        async function* check(): AsyncIterable<StreamEvent> {
          yield { type: "text", delta: JSON.stringify({ tools: [] }) };
          yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
          yield { type: "finish", reason: "stop" };
        }
        return check();
      }
      const call = steps[i++];
      async function* stream(): AsyncIterable<StreamEvent> {
        if (call) {
          yield { type: "tool_call", index: 0, id: `tc-${i}`, name: call.name, args: call.args };
          yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
          yield { type: "finish", reason: "tool_calls" };
          return;
        }
        yield { type: "text", delta: "done" };
        yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
        yield { type: "finish", reason: "stop" };
      }
      return stream();
    },
  };
}

afterEach(() => {
  if (prevUserConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = prevUserConfig;
  if (prevLogPath === undefined) delete process.env["PROOF_H4_LOG"];
  else process.env["PROOF_H4_LOG"] = prevLogPath;
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("proof item 4: build server card, call card, corrected args, real name, refused repeat", () => {
  test("build asks server card then call card, sends one request with corrected args, and logs real name", async () => {
    const root = tempDir("koichi-h4-build-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    const toolsFile = join(root, "tools.json");
    const logFile = join(root, "requests.log");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;
    process.env["PROOF_H4_LOG"] = logFile;

    writeJson(toolsFile, [
      {
        name: "submit",
        description: "Submit a typed item",
        inputSchema: {
          type: "object",
          properties: {
            count: { type: "integer" },
            dryRun: { type: "boolean" },
            tags: { type: "array", items: { type: "string" } },
          },
          required: ["count", "dryRun", "tags"],
        },
      },
    ]);
    writeJson(userPath, {
      mcp: {
        servers: {
          demo: {
            command: process.execPath,
            args: [SERVER_FIXTURE, "--tools-file", toolsFile],
            env: { MCP_FIXTURE_LOG: "${PROOF_H4_LOG}" },
          },
        },
      },
    });

    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      requireAuth: true,
      providerFactory: () =>
        sequenceProvider([
          { name: "mcp_search", args: { server: "demo" } },
          {
            name: "mcp_call",
            args: { tool: "demo__submit", arguments: { count: "42", dryRun: "true", tags: "alpha" } },
          },
        ]),
    });
    const client: DaemonClient = await connectLocal({ stateDir }, INFO);
    try {
      const { session } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot,
        mode: "build",
        attended: true,
      });
      const sid = session.sessionId;
      await client.request("sessions.subscribe", { sessionId: sid });
      const feed = client.notifications()[Symbol.asyncIterator]();

      await client.request("prompt", { sessionId: sid, text: "submit item" });

      // 1. Server card comes first; 0 tools/call logged.
      const serverAsk = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened");
      expect(String(serverAsk["title"])).toContain("mcp-server demo");
      expect(serverAsk["grantable"]).toBe(false);
      expect(serverAsk["alwaysAllowable"]).toBeUndefined();
      expect(readCalls(logFile)).toHaveLength(0);

      await client.request("approvals.respond", {
        sessionId: sid,
        askId: String(serverAsk["askId"]),
        argHash: String(serverAsk["argHash"]),
        decision: "once",
      });

      // 2. Call card comes second with the real name and corrected arguments; still 0 tools/call logged.
      const callAsk = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened");
      expect(callAsk["tool"]).toBe("demo__submit");
      expect(String(callAsk["title"])).toContain("Server: demo");
      expect(String(callAsk["title"])).toContain("Tool: demo__submit");
      expect(String(callAsk["title"])).toContain('"count":42');
      expect(String(callAsk["title"])).toContain('"dryRun":true');
      expect(String(callAsk["title"])).toContain('"tags":["alpha"]');
      expect(callAsk["alwaysAllowable"]).toBe(true);
      expect(readCalls(logFile)).toHaveLength(0);

      await client.request("approvals.respond", {
        sessionId: sid,
        askId: String(callAsk["askId"]),
        argHash: String(callAsk["argHash"]),
        decision: "once",
      });

      const end = await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended");
      expect(end["status"]).toBe("succeeded");

      // 3. Server logged exactly one tools/call with the corrected arguments.
      const calls = readCalls(logFile);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.params?.name).toBe("submit");
      expect(calls[0]!.params?.arguments).toEqual({ count: 42, dryRun: true, tags: ["alpha"] });

      // 4. Event log records the real tool name, not mcp_call.
      const proposed = db.query("SELECT payload FROM events WHERE kind = 'tool.proposed' ORDER BY id ASC").all() as Array<{ payload: string }>;
      expect(proposed.some((r) => JSON.parse(r.payload).tool === "demo__submit")).toBe(true);
      const approved = db.query("SELECT payload FROM events WHERE kind = 'tool.approved' ORDER BY id ASC").all() as Array<{ payload: string }>;
      expect(approved.some((r) => JSON.parse(r.payload).tool === "demo__submit")).toBe(true);
      expect(approved.some((r) => JSON.parse(r.payload).tool === "mcp_call")).toBe(false);
    } finally {
      await client.close().catch(() => undefined);
      await daemon.close();
      db.close();
    }
  }, 15000);

  test("refused call stays refused when repeated through mcp_call", async () => {
    const root = tempDir("koichi-h4-refused-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    const toolsFile = join(root, "tools.json");
    const logFile = join(root, "requests.log");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;
    process.env["PROOF_H4_LOG"] = logFile;

    writeJson(toolsFile, [
      {
        name: "submit",
        description: "Submit a typed item",
        inputSchema: {
          type: "object",
          properties: { count: { type: "integer" } },
          required: ["count"],
        },
      },
    ]);
    writeJson(userPath, {
      mcp: {
        servers: {
          demo: {
            command: process.execPath,
            args: [SERVER_FIXTURE, "--tools-file", toolsFile],
            env: { MCP_FIXTURE_LOG: "${PROOF_H4_LOG}" },
          },
        },
      },
    });

    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      requireAuth: true,
      providerFactory: () =>
        sequenceProvider([
          { name: "mcp_search", args: { server: "demo" } },
          { name: "mcp_call", args: { tool: "demo__submit", arguments: { count: "7" } } },
          { name: "mcp_call", args: { tool: "demo__submit", arguments: { count: "7" } } },
          { name: "mcp_call", args: { tool: "demo__submit", arguments: { count: 7 } } },
        ]),
    });
    const client: DaemonClient = await connectLocal({ stateDir }, INFO);
    try {
      const { session } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot,
        mode: "build",
        attended: true,
      });
      const sid = session.sessionId;
      await client.request("sessions.subscribe", { sessionId: sid });
      const feed = client.notifications()[Symbol.asyncIterator]();

      await client.request("prompt", { sessionId: sid, text: "try submit" });
      const serverAsk = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened");
      await client.request("approvals.respond", {
        sessionId: sid,
        askId: String(serverAsk["askId"]),
        argHash: String(serverAsk["argHash"]),
        decision: "once",
      });

      const callAsk = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened");
      expect(callAsk["tool"]).toBe("demo__submit");
      await client.request("approvals.respond", {
        sessionId: sid,
        askId: String(callAsk["askId"]),
        argHash: String(callAsk["argHash"]),
        decision: "deny",
        reason: "no submit",
      });

      // Must finish without asking again for either repeat through mcp_call.
      const end = await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended");
      expect(end["status"]).toBe("succeeded");
      expect(readCalls(logFile)).toHaveLength(0);

      const denied = db.query("SELECT payload FROM events WHERE kind = 'tool.denied'").all() as Array<{ payload: string }>;
      expect(denied.filter((r) => JSON.parse(r.payload).tool === "demo__submit").length).toBeGreaterThanOrEqual(3);
    } finally {
      await client.close().catch(() => undefined);
      await daemon.close();
      db.close();
    }
  }, 15000);
});
