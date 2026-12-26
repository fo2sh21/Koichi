import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connectLocal, type DaemonClient } from "../src/client/index.ts";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { askIdAtPause, askIdBeforeRow } from "../src/daemon/ask-id.ts";
import { projectEvents } from "../src/daemon/project.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { extractPendingAsk } from "../src/daemon/sessions/turns.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { mcpOutsideItemsForState } from "../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { TuiStore } from "../packages/tui/src/store.ts";

setDefaultTimeout(40_000);

const FIXTURE = resolve(import.meta.dir, "fixtures/mcp/server.mjs");
const INFO = { name: "test", version: "0", kind: "human" } as const;
const dirs: string[] = [];
const prevEnv = {
  userConfig: process.env[USER_CONFIG_ENV],
  skillsHome: process.env["KOICHI_SKILLS_HOME"],
};

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

function callCount(logFile: string): number {
  if (!existsSync(logFile)) return 0;
  const text = readFileSync(logFile, "utf8").trim();
  if (text.length === 0) return 0;
  return text
    .split("\n")
    .map((line) => JSON.parse(line) as { method?: string })
    .filter((msg) => msg.method === "tools/call").length;
}

function callToolProvider(server: string, tool: string, args: Record<string, unknown>): Provider {
  let step = 0;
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
      const cur = step++;
      async function* stream(): AsyncIterable<StreamEvent> {
        if (cur === 0) {
          yield { type: "tool_call", index: 0, id: `tc-${cur}`, name: "mcp_search", args: { server } };
          yield { type: "usage", usage: { inputTokens: 2, outputTokens: 2 } };
          yield { type: "finish", reason: "tool_calls" };
          return;
        }
        if (cur === 1) {
          yield { type: "tool_call", index: 0, id: `tc-${cur}`, name: "mcp_call", args: { tool, arguments: args } };
          yield { type: "usage", usage: { inputTokens: 2, outputTokens: 2 } };
          yield { type: "finish", reason: "tool_calls" };
          return;
        }
        yield { type: "text", delta: "done" };
        yield { type: "usage", usage: { inputTokens: 2, outputTokens: 2 } };
        yield { type: "finish", reason: "stop" };
      }
      return stream();
    },
  };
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

afterEach(() => {
  if (prevEnv.userConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = prevEnv.userConfig;
  if (prevEnv.skillsHome === undefined) delete process.env["KOICHI_SKILLS_HOME"];
  else process.env["KOICHI_SKILLS_HOME"] = prevEnv.skillsHome;
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("a later pause on the same proposal gets a new ask id", () => {
  test("removing the server approval mid-call: new ids, old id refused, one server call", async () => {
    const base = tempDir("lma-askid-remove-");
    const fakeHome = join(base, "home");
    const stateDir = join(fakeHome, ".koichi", "state");
    const userConfig = join(fakeHome, ".koichi", "config.json");
    const skillsHome = join(base, "skills-home");
    const projectRoot = join(base, "proj");
    for (const d of [stateDir, skillsHome, projectRoot]) mkdirSync(d, { recursive: true });
    process.env[USER_CONFIG_ENV] = userConfig;
    process.env["KOICHI_SKILLS_HOME"] = skillsHome;
    const logFile = join(base, "requests.jsonl");
    const toolsFile = join(projectRoot, "tools.json");
    writeJson(toolsFile, [{ name: "echo", description: "Echo text.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }]);
    writeJson(userConfig, {
      mcp: { servers: { demo: { command: process.execPath, args: [FIXTURE, "--tools-file", toolsFile], env: { MCP_FIXTURE_LOG: logFile } } } },
    });
    const items = mcpOutsideItemsForState(stateDir, projectRoot, userConfig);
    const item = items.find((i) => i.name === "demo")!;
    const seen = inspectItem(item, { projectRoot });
    new OutsideApprovals(stateDir).approve(item, seen, { clientId: "owner", name: "owner", kind: "human", scopes: ["admin"] });
    openDefinitionStore(stateDir).remember("demo", seen.hash, {
      protocol: "legacy",
      tools: [{ name: "echo", description: "Echo text.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }],
      resources: [],
    });
    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      providerFactory: () => callToolProvider("demo", "demo__echo", { text: "hi" }),
      outsideItems: (root) => mcpOutsideItemsForState(stateDir, root, userConfig),
    });
    let human: DaemonClient | undefined;
    try {
      human = await connectLocal({ stateDir }, INFO);
      const { session } = await human.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot, mode: "build" });
      const sid = session.sessionId;
      await human.request("sessions.subscribe", { sessionId: sid });
      const feed = human.notifications()[Symbol.asyncIterator]();
      const { turnId } = await human.request<{ turnId: string }>("prompt", { sessionId: sid, text: "call echo" });
      const callAsk = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened");
      expect(String(callAsk["title"])).not.toContain("mcp-server");
      const firstId = String(callAsk["askId"]);
      expect(firstId).toMatch(/^p[0-9]+$/);

      new OutsideApprovals(stateDir).remove("mcp-server", "demo");
      const firstAnswer = await human.request("approvals.respond", {
        sessionId: sid,
        askId: firstId,
        argHash: String(callAsk["argHash"]),
        decision: "once",
      });
      expect(firstAnswer).toEqual({ accepted: true });

      const serverAsk = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened");
      expect(String(serverAsk["title"])).toContain("mcp-server demo");
      const serverAskId = String(serverAsk["askId"]);
      expect(serverAskId).not.toBe(firstId);
      expect(serverAskId).toMatch(/^p[0-9]+-[0-9]+$/);
      expect(callCount(logFile)).toBe(0);

      const lateOld = await human.request("approvals.respond", {
        sessionId: sid,
        askId: firstId,
        argHash: String(callAsk["argHash"]),
        decision: "once",
      });
      expect(lateOld).toMatchObject({ accepted: false, outcome: "already_answered" });

      const serverAnswer = await human.request("approvals.respond", {
        sessionId: sid,
        askId: serverAskId,
        argHash: String(serverAsk["argHash"]),
        decision: "once",
      });
      expect(serverAnswer).toEqual({ accepted: true });

      const callAsk2 = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened");
      expect(String(callAsk2["title"])).not.toContain("mcp-server");
      const secondCallId = String(callAsk2["askId"]);
      expect(secondCallId).toMatch(/^p[0-9]+-[0-9]+$/);
      expect(secondCallId).not.toBe(firstId);
      expect(secondCallId).not.toBe(serverAskId);
      expect(callCount(logFile)).toBe(0);

      const lateServer = await human.request("approvals.respond", {
        sessionId: sid,
        askId: serverAskId,
        argHash: String(serverAsk["argHash"]),
        decision: "once",
      });
      expect(lateServer).toMatchObject({ accepted: false, outcome: "already_answered" });

      const secondAnswer = await human.request("approvals.respond", {
        sessionId: sid,
        askId: secondCallId,
        argHash: String(callAsk2["argHash"]),
        decision: "once",
      });
      expect(secondAnswer).toEqual({ accepted: true });
      const ended = await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended");
      expect(ended["status"]).toBe("succeeded");
      expect(callCount(logFile)).toBe(1);
      expect(readRun(db, turnId).some((e) => e.kind === "run.interrupted")).toBe(false);
    } finally {
      await human?.close().catch(() => undefined);
      await daemon.close();
      db.close();
    }
  });

  test("the id comes from the log, survives a reopen, and resolves the matching ask", () => {
    const base = tempDir("lma-askid-log-");
    const dbPath = join(base, "harness.db");
    let db = openLog(dbPath);
    const callbacks = (d: ReturnType<typeof openLog>) => ({
      pauseAskIdFor: (runId: string, pauseEventId: number, proposalId: number | null) =>
        askIdAtPause(d, runId, pauseEventId) ?? (proposalId !== null ? `p${proposalId}` : `e${pauseEventId}`),
      pausedAskBefore: (runId: string, rowId: number) => askIdBeforeRow(d, runId, rowId),
    });
    try {
      startRun(db, "r1", { tier: "direct" });
      const prop = appendEvent(db, "r1", "tool.proposed", { nodeId: "n1", tool: "write_file", args: {} }, { actor: "model" });
      appendEvent(db, "r1", "run.paused", { reason: "awaiting-lease", tool: "write_file" }, { actor: "kernel", parentId: prop.id });
      const pause1 = appendEvent(db, "r1", "run.paused", { reason: "awaiting-ask", tool: "write_file", askScope: "always_ask_class" }, { actor: "kernel", parentId: prop.id });
      const [open1] = projectEvents(pause1, callbacks(db));
      expect(open1).toMatchObject({ type: "ask.opened", askId: `p${prop.id}` });
      const answered1 = appendEvent(db, "r1", "ask.resolved", { humanApprovalId: "h1" }, { actor: "user" });
      const [resolved1] = projectEvents(answered1, callbacks(db));
      expect(resolved1).toMatchObject({ type: "ask.resolved", askId: `p${prop.id}` });

      const pause2 = appendEvent(db, "r1", "run.paused", { reason: "awaiting-ask", tool: "write_file", askScope: "always_ask_class" }, { actor: "kernel", parentId: prop.id });
      const expected = `p${prop.id}-${pause2.id}`;
      const [open2] = projectEvents(pause2, callbacks(db));
      expect(open2).toMatchObject({ type: "ask.opened", askId: expected });
      expect(extractPendingAsk(db, "r1")?.askId).toBe(expected);
      db.close();
      db = openLog(dbPath);
      expect(extractPendingAsk(db, "r1")?.askId).toBe(expected);
      const approved2 = appendEvent(db, "r1", "tool.approved", { nodeId: "n1", proposalId: prop.id, tool: "write_file", humanApprovalId: "h2" }, { actor: "kernel", parentId: prop.id });
      const [resolved2] = projectEvents(approved2, callbacks(db));
      expect(resolved2).toMatchObject({ type: "ask.resolved", askId: expected });
    } finally {
      db.close();
    }
  });

  test("TUI attaches review reasons and denied results to a later ask id", () => {
    const store = new TuiStore("s1");
    const items = [
      { type: "tool_call", turnId: "t1", itemId: "7", tool: "read_file", title: "f.txt", args: {} },
      { type: "tool.reviewed", turnId: "t1", itemId: "7", verdict: "ask", reason: "outside the task", model: "stub/model" },
      { type: "ask.opened", askId: "p7-99", turnId: "t1", kind: "tool", tool: "read_file", title: "read f.txt", argHash: "h" },
    ] as const;
    items.forEach((item, i) => store.applyEvent({ sessionId: "s1", cursor: i, item: item as never }));
    expect(store.getSnapshot().asks[0]?.reviewReason).toBe("outside the task");
    store.applyEvent({
      sessionId: "s1",
      cursor: 4,
      item: { type: "ask.resolved", askId: "p7-99", decision: "denied", by: { clientId: "user", kind: "human" }, reason: "no" },
    });
    const row = store.getSnapshot().rows.find((r) => r.kind === "tool");
    expect(row).toMatchObject({ kind: "tool", status: "denied" });
  });
});
