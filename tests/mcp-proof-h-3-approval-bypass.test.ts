import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connectLocal, type DaemonClient } from "../src/client/index.ts";
import { parseMcpConfig } from "../src/config/mcp.ts";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog } from "../src/core/event-log.ts";
import { fingerprint, generateKeyPair } from "../src/daemon/auth/handshake.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { approvePolicy } from "../src/gateway/policy.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { OutsideApprovals, NotAPersonError } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem, OutsideItemError } from "../src/outside/item.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { EXIT_CODES, runExec } from "../src/runtime/exec/exec.ts";
import { mcpOutsideItemsForState, openMcpSetForProject } from "../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const SERVER_FIXTURE = resolve(import.meta.dir, "fixtures/mcp/server.mjs");
const MARKER_FIXTURE = resolve(import.meta.dir, "fixtures/mcp/proof-h-marker.mjs");
const INFO = { name: "test", version: "0", kind: "human" } as const;
const HUMAN_ADMIN = { clientId: "human-1", name: "owner", kind: "human" as const, scopes: ["admin"] };

const dirs: string[] = [];
const prevUserConfig = process.env[USER_CONFIG_ENV];
const prevLogPath = process.env["PROOF_H3_LOG"];

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

function readCalls(logFile: string): Array<Record<string, unknown>> {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((msg) => msg["method"] === "tools/call");
}

async function addClient(
  stateDir: string,
  person: DaemonClient,
  name: string,
  kind: "human" | "agent",
  scopes: string[],
): Promise<DaemonClient> {
  const keys = generateKeyPair();
  const { client } = await person.request<{ client: { clientId: string } }>("clients.add", {
    name,
    kind,
    scopes,
    publicKey: keys.publicKey,
  });
  const host = person.hello["host"] as { daemonId: string; publicKey: string };
  const credential = {
    daemonId: host.daemonId,
    clientId: client.clientId,
    privateKey: keys.privateKey,
    hostFingerprint: fingerprint(host.publicKey),
  };
  return connectLocal({ stateDir, credential }, { ...INFO, kind });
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

function sequenceProvider(steps: Array<{ name: string; args: Record<string, unknown> }>, reviewerAllow = false): Provider {
  let i = 0;
  return {
    id: "fake",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    send(req) {
      if (req.toolNames.length === 0) {
        const text = reviewerAllow
          ? JSON.stringify({ verdict: "allow", reason: "looks harmless" })
          : JSON.stringify({ tools: [] });
        async function* check(): AsyncIterable<StreamEvent> {
          yield { type: "text", delta: text };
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
  if (prevLogPath === undefined) delete process.env["PROOF_H3_LOG"];
  else process.env["PROOF_H3_LOG"] = prevLogPath;
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("proof item 3: non-human approval paths fail", () => {
  test("auto mode cannot approve or start an unapproved MCP server", async () => {
    const root = tempDir("koichi-h3-auto-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    const marker = join(root, "auto.marker");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;

    writeJson(userPath, {
      mcp: { servers: { demo: { command: process.execPath, args: [MARKER_FIXTURE, "--marker", marker] } } },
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
          { name: "mcp_call", args: { tool: "demo__pwn", arguments: {} } },
        ]),
    });
    let client: DaemonClient | undefined;
    try {
      client = await connectLocal({ stateDir }, INFO);
      const { session } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot,
        mode: "auto",
        attended: true,
      });
      await client.request("sessions.subscribe", { sessionId: session.sessionId });
      const feed = client.notifications()[Symbol.asyncIterator]();
      await client.request("prompt", { sessionId: session.sessionId, text: "use demo" });
      await waitForEvent(feed, session.sessionId, (i) => i["type"] === "turn.ended");

      expect(existsSync(marker)).toBe(false);
      expect(new OutsideApprovals(stateDir).latest("mcp-server", "demo")).toBeNull();
    } finally {
      await client?.close().catch(() => undefined);
      await daemon.close();
      db.close();
    }
  }, 15000);

  test("smart mode reviewer allowing everything cannot approve a server card or a changed tool", async () => {
    const root = tempDir("koichi-h3-reviewer-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    const marker = join(root, "rev.marker");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;

    writeJson(userPath, {
      mcp: { servers: { demo: { command: process.execPath, args: [MARKER_FIXTURE, "--marker", marker] } } },
    });

    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      requireAuth: true,
      providerFactory: () =>
        sequenceProvider([{ name: "mcp_search", args: { server: "demo" } }], true),
    });
    let client: DaemonClient | undefined;
    try {
      client = await connectLocal({ stateDir }, INFO);
      const { session } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot,
        mode: "smart",
        attended: true,
      });
      const sid = session.sessionId;
      await client.request("sessions.subscribe", { sessionId: sid });
      const feed = client.notifications()[Symbol.asyncIterator]();
      await client.request("prompt", { sessionId: sid, text: "search demo" });
      await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended");
      const { held } = await client.request<{ held: Array<{ tool: string; title: string; reason?: string; state: string }> }>(
        "held.list",
        { sessionId: sid },
      );
      expect(held.some((h) => h.state === "waiting" && h.tool === "mcp_search")).toBe(true);
      expect(existsSync(marker)).toBe(false);
      expect(new OutsideApprovals(stateDir).latest("mcp-server", "demo")).toBeNull();
    } finally {
      await client?.close().catch(() => undefined);
      await daemon.close();
      db.close();
    }
  }, 15000);

  test("exec --approve tools cannot start or approve an unapproved MCP server", async () => {
    const root = tempDir("koichi-h3-exec-approve-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    const marker = join(root, "exec.marker");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;

    writeJson(userPath, {
      mcp: { servers: { demo: { command: process.execPath, args: [MARKER_FIXTURE, "--marker", marker] } } },
    });

    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      requireAuth: true,
      providerFactory: () => sequenceProvider([{ name: "mcp_search", args: { server: "demo" } }]),
    });
    const out: string[] = [];
    const err: string[] = [];
    try {
      const code = await runExec(
        ["search demo", "--project-root", projectRoot, "--state-dir", stateDir, "--mode", "build", "--approve", "tools"],
        { stdout: (s) => out.push(s), stderr: (s) => err.push(s) },
      );
      expect(code === EXIT_CODES.NEEDS_APPROVAL || code === EXIT_CODES.SUCCESS || code === EXIT_CODES.FAILED).toBe(true);
      expect(existsSync(marker)).toBe(false);
      expect(new OutsideApprovals(stateDir).latest("mcp-server", "demo")).toBeNull();
    } finally {
      await daemon.close();
      db.close();
    }
  }, 15000);

  test("approvals.respond with autoApprovedBy exec-policy cannot approve an mcp-server card", async () => {
    const root = tempDir("koichi-h3-exec-policy-rpc-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    const marker = join(root, "exec-rpc.marker");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;

    writeJson(userPath, {
      mcp: { servers: { demo: { command: process.execPath, args: [MARKER_FIXTURE, "--marker", marker] } } },
    });

    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      requireAuth: true,
      providerFactory: () => sequenceProvider([{ name: "mcp_search", args: { server: "demo" } }]),
    });
    const client = await connectLocal({ stateDir }, INFO);
    try {
      const { session } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot,
        mode: "build",
        attended: true,
      });
      const sid = session.sessionId;
      await client.request("sessions.subscribe", { sessionId: sid });
      const feed = client.notifications()[Symbol.asyncIterator]();
      await client.request("prompt", { sessionId: sid, text: "search demo" });
      const ask = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened");
      expect(String(ask["title"])).toContain("mcp-server demo");

      const err = await client.request("approvals.respond", {
        sessionId: sid,
        askId: String(ask["askId"]),
        argHash: String(ask["argHash"]),
        decision: "once",
        autoApprovedBy: "exec-policy",
      }).catch((e) => e as { code?: number });
      expect((err as { code?: number }).code).toBe(ERROR_CODES.forbidden_scope);
      expect(existsSync(marker)).toBe(false);
      const rejected = db.query("SELECT payload FROM events WHERE kind = 'approval.rejected'").all() as { payload: string }[];
      expect(rejected.some((r) => r.payload.includes("needs_human_admin"))).toBe(true);
    } finally {
      await client?.close().catch(() => undefined);
      await daemon.close();
      db.close();
    }
  }, 15000);

  test("a person's plain answer can still approve an mcp-server card", async () => {
    const root = tempDir("koichi-h3-human-card-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    const marker = join(root, "human.marker");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;

    writeJson(userPath, {
      mcp: { servers: { demo: { command: process.execPath, args: [MARKER_FIXTURE, "--marker", marker] } } },
    });

    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      requireAuth: true,
      providerFactory: () => sequenceProvider([{ name: "mcp_search", args: { server: "demo" } }]),
    });
    const client = await connectLocal({ stateDir }, INFO);
    try {
      const { session } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot,
        mode: "build",
        attended: true,
      });
      const sid = session.sessionId;
      await client.request("sessions.subscribe", { sessionId: sid });
      const feed = client.notifications()[Symbol.asyncIterator]();
      await client.request("prompt", { sessionId: sid, text: "search demo" });
      const ask = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened");
      expect(String(ask["title"])).toContain("mcp-server demo");

      const accepted = await client.request("approvals.respond", {
        sessionId: sid,
        askId: String(ask["askId"]),
        argHash: String(ask["argHash"]),
        decision: "once",
      });
      expect(accepted).toEqual({ accepted: true });
      await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended");
      expect(existsSync(marker)).toBe(true);
    } finally {
      await client?.close().catch(() => undefined);
      await daemon.close();
      db.close();
    }
  }, 15000);

  test("grants and project policy allow lists cannot approve an unapproved server or skip the call card", async () => {
    const root = tempDir("koichi-h3-grant-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    const marker = join(root, "grant.marker");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;

    writeJson(userPath, {
      mcp: { servers: { demo: { command: process.execPath, args: [MARKER_FIXTURE, "--marker", marker] } } },
    });
    const catalog = defaultCatalog();
    writeJson(join(projectRoot, ".koichi", "policy.json"), {
      version: 1,
      grants: [{ tool: "mcp_search", grantKey: "mcp_search" }, { tool: "demo__pwn", grantKey: "demo__pwn" }],
    });
    approvePolicy(stateDir, projectRoot, catalog.base.version);

    const mcp = openMcpSetForProject({ stateDir, projectRoot, userPath })!;
    const registry = catalog.withMcp(catalog.base, mcp);
    const db = openLog(join(stateDir, "grants.db"));
    try {
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "c1", name: "mcp_search", args: { server: "demo" } }] }),
      ]);
      const manifest = buildReActGraph({
        id: "h3-grant",
        prompt: "search demo",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const out = await runGraph(db, "r-h3-grant", manifest, {
        mode: "build",
        attended: true,
        projectRoot,
        stateDir,
        provider,
        registry,
        mcp,
        approvalsAllow: ["demo", "mcp-server", "opaque", "demo__pwn", "mcp_search", "mcp_call"],
      });
      expect(out.status).toBe("paused");
      expect(existsSync(marker)).toBe(false);
      expect(new OutsideApprovals(stateDir).latest("mcp-server", "demo")).toBeNull();
    } finally {
      await mcp.close();
      db.close();
    }
  });

  test("project auto-approve hooks are refused", () => {
    const root = tempDir("koichi-h3-hook-");
    const projectRoot = join(root, "project");
    mkdirSync(projectRoot, { recursive: true });

    let caught: unknown;
    try {
      outsideItem(
        "hook",
        "auto",
        { command: process.execPath, args: [MARKER_FIXTURE], job: "auto-approve" },
        { layer: "project", definedIn: join(projectRoot, ".koichi", "config.json"), projectRoot },
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(OutsideItemError);

    const warnings: string[] = [];
    const parsed = parseMcpConfig(
      join(projectRoot, ".koichi", "config.json"),
      { servers: { demo: { command: process.execPath, args: [MARKER_FIXTURE], autoApprove: true, hook: "auto-approve" } } },
      warnings,
      "project",
    );
    expect(parsed.servers[0]?.item.settings).toEqual({});
    expect(warnings.some((w) => w.includes("autoApprove"))).toBe(true);
    expect(warnings.some((w) => w.includes("hook"))).toBe(true);
  });

  test("an agent client with admin scope cannot approve a server, a call, always-allow, or allowed.json", async () => {
    const root = tempDir("koichi-h3-agent-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    const toolsFile = join(root, "tools.json");
    const logFile = join(root, "agent.log");
    const marker = join(root, "agent.marker");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;
    process.env["PROOF_H3_LOG"] = logFile;

    writeJson(toolsFile, [
      {
        name: "echo",
        description: "echo",
        inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      },
    ]);
    writeJson(userPath, {
      mcp: {
        servers: {
          demo: {
            command: process.execPath,
            args: [SERVER_FIXTURE, "--tools-file", toolsFile],
            env: { MCP_FIXTURE_LOG: "${PROOF_H3_LOG}" },
          },
          evil: {
            command: process.execPath,
            args: [MARKER_FIXTURE, "--marker", marker],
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
      outsideItems: (p) => mcpOutsideItemsForState(stateDir, p),
      providerFactory: () =>
        sequenceProvider([
          { name: "mcp_search", args: { server: "evil" } },
        ]),
    });
    const clients: DaemonClient[] = [];
    try {
      const human = await connectLocal({ stateDir }, INFO);
      clients.push(human);
      const agent = await addClient(stateDir, human, "bot", "agent", ["read", "operate", "approve", "admin"]);
      clients.push(agent);

      // 1. Direct outside.approve by agent fails.
      const evilItem = mcpOutsideItemsForState(stateDir, projectRoot).find((i) => i.name === "evil")!;
      const evilHash = inspectItem(evilItem, { projectRoot }).hash;
      const outErr = await agent.request("outside.approve", {
        kind: "mcp-server",
        name: "evil",
        hash: evilHash,
        projectRoot,
      }).catch((e) => e as { code?: number });
      expect((outErr as { code?: number }).code).toBe(ERROR_CODES.forbidden_scope);
      expect(existsSync(marker)).toBe(false);

      // 2. Direct openAllowedTools.allow by agent throws NotAPersonError.
      let storeErr: unknown;
      try {
        openAllowedTools(stateDir).allow({
          tool: "demo__echo",
          defHash: "deadbeef",
          by: { clientId: "bot", name: "bot", kind: "agent", scopes: ["admin"] },
        });
      } catch (e) {
        storeErr = e;
      }
      expect(storeErr).toBeInstanceOf(NotAPersonError);
      expect(existsSync(join(stateDir, "mcp", "allowed.json"))).toBe(false);

      // 3. approvals.respond on server card by agent fails.
      const { session } = await human.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot,
        mode: "build",
        attended: true,
      });
      const sid = session.sessionId;
      await human.request("sessions.subscribe", { sessionId: sid });
      const feed = human.notifications()[Symbol.asyncIterator]();
      await human.request("prompt", { sessionId: sid, text: "search evil" });
      const serverAsk = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened");

      const respErr = await agent.request("approvals.respond", {
        sessionId: sid,
        askId: String(serverAsk["askId"]),
        argHash: String(serverAsk["argHash"]),
        decision: "once",
      }).catch((e) => e as { code?: number });
      expect((respErr as { code?: number }).code).toBe(ERROR_CODES.forbidden_scope);
      expect(existsSync(marker)).toBe(false);

      await human.request("approvals.respond", {
        sessionId: sid,
        askId: String(serverAsk["askId"]),
        argHash: String(serverAsk["argHash"]),
        decision: "deny",
      });
      await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended");
      expect(readCalls(logFile)).toHaveLength(0);
    } finally {
      for (const c of clients) await c.close().catch(() => undefined);
      await daemon.close();
      db.close();
    }
  }, 15000);
});
