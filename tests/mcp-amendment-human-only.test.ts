import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { appendEvent, openLog } from "../src/core/event-log.ts";
import { createDispatcher } from "../src/daemon/dispatch.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { isHumanOnlyAsk } from "../src/daemon/sessions/provenance.ts";
import { heldNeedsHuman } from "../src/daemon/sessions/held-log.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { mcpOutsideItemsForState } from "../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import type { ToolRegistry } from "../src/tools/registry.ts";

setDefaultTimeout(40_000);

const FIXTURE = resolve(import.meta.dir, "fixtures/mcp/server.mjs");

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

function ctx(connectionId: string, client: NonNullable<ConnectionContext["client"]>): ConnectionContext {
  return {
    connectionId,
    channel: "pipe",
    client,
    sendNotification: () => {},
    close: () => {},
    closed: false,
    bufferedBytes: () => 0,
  };
}

const ownerCtx = ctx("c-owner", { clientId: "owner", name: "owner", kind: "human", scopes: ["admin", "approve", "operate", "read"], projects: [] });
const agentCtx = ctx("c-agent", { clientId: "bot", name: "bot", kind: "agent", scopes: ["approve", "operate", "read"], projects: [] });
const execCtx = ctx("c-exec", { clientId: "exec", name: "exec", kind: "human", scopes: ["approve", "operate", "read"], projects: [] });

function toolProvider(name: string, args: Record<string, unknown>): Provider {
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
          yield { type: "tool_call", index: 0, id: "tc-1", name, args };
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

interface Fixture {
  stateDir: string;
  projectRoot: string;
  logFile: string;
  userConfig: string;
  dispatcher: ReturnType<typeof createDispatcher>;
  sessions: SessionStore;
  db: ReturnType<typeof openLog>;
  envRunId: string;
  close(): Promise<void>;
}

async function setupFixture(
  prefix: string,
  mode: "build" | "smart",
  propose: { name: string; args: Record<string, unknown> } = { name: "mcp_call", args: { tool: "demo__echo", arguments: { text: "hi" } } },
): Promise<Fixture> {
  const base = tempDir(prefix);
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
  writeJson(toolsFile, [
    { name: "echo", description: "Echo text.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
  ]);
  writeJson(userConfig, {
    mcp: {
      servers: {
        demo: { command: process.execPath, args: [FIXTURE, "--tools-file", toolsFile], env: { MCP_FIXTURE_LOG: logFile } },
      },
    },
  });
  const item = mcpOutsideItemsForState(stateDir, projectRoot, userConfig).find((i) => i.name === "demo")!;
  const seen = inspectItem(item, { projectRoot });
  new OutsideApprovals(stateDir).approve(item, seen, { clientId: "owner", name: "owner", kind: "human", scopes: ["admin"] });
  openDefinitionStore(stateDir).remember("demo", seen.hash, {
    protocol: "legacy",
    tools: [
      {
        name: "echo",
        description: "Echo text.",
        inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      },
    ],
    resources: [],
  });
  const db = openLog(join(stateDir, "harness.db"));
  const sessions = new SessionStore(db);
  const fanout = new Fanout({ db, sessions, pollMs: 10 });
  const dispatcher = createDispatcher({
    sessions,
    fanout,
    daemonVersion: "test",
    capabilities: [],
    db,
    stateDir,
    catalog: defaultCatalog(),
    providerFactory: () => toolProvider(propose.name, propose.args),
    outsideItems: (root) => mcpOutsideItemsForState(stateDir, root, userConfig),
  });
  const envRunId = "env-run-1";
  db.query("INSERT INTO runs (id, status, tier, profile, created_at) VALUES (?, 'running', 'direct', 'coding', ?)").run(envRunId, new Date().toISOString());
  appendEvent(
    db,
    envRunId,
    "plan.amendment_approved",
    {
      approvedBy: "user",
      humanApprovalId: "prior-amend",
      updatedEnvelope: { allowedTools: ["read_file", "mcp_search"], maxEffectClass: "read", allowOutsideRoot: false },
    },
    { actor: "user" },
  );
  db.query("UPDATE runs SET status = 'succeeded' WHERE id = ?").run(envRunId);
  return {
    stateDir,
    projectRoot,
    logFile,
    userConfig,
    dispatcher,
    sessions,
    db,
    envRunId,
    async close() {
      await dispatcher.close();
      db.close();
    },
  };
}

async function waitWaiting(sessions: SessionStore, sessionId: string): Promise<void> {
  const rec = sessions.get(sessionId)!;
  for (let i = 0; i < 300; i++) {
    if (rec.turn?.phase === "waiting") return;
    if (!rec.turn) break;
    await Bun.sleep(20);
  }
  throw new Error("turn did not pause");
}

async function waitIdle(sessions: SessionStore, sessionId: string): Promise<void> {
  const rec = sessions.get(sessionId)!;
  for (let i = 0; i < 300; i++) {
    if (!rec.turn) return;
    await Bun.sleep(20);
  }
  throw new Error("turn did not end");
}

async function errorCode(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
    return undefined;
  } catch (e) {
    return (e as { code?: unknown } | null)?.code;
  }
}

afterEach(() => {
  if (prevEnv.userConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = prevEnv.userConfig;
  if (prevEnv.skillsHome === undefined) delete process.env["KOICHI_SKILLS_HOME"];
  else process.env["KOICHI_SKILLS_HOME"] = prevEnv.skillsHome;
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("plan amendment asks for MCP tools are human-only", () => {
  test("unit: an MCP amendment is human-only by marker, registered kind, bridge name or missing MCP-style name", () => {
    const ask = (over: Record<string, unknown>) => ({ askId: "a", argHash: "h", proposalEventId: 1, ...over }) as Parameters<typeof isHumanOnlyAsk>[0];
    expect(isHumanOnlyAsk(ask({ kind: "amendment", askScope: "amendment", tool: "demo__echo", mcpDefHash: "abc" }))).toBe(true);
    const fakeMcp = { name: "demo__echo", mcp: { server: "demo", tool: "echo", defHash: "abc" } } as unknown as import("../src/tools/contracts.ts").ToolDef;
    const registry = { tools: new Map(), byName: {}, version: "v", hidden: (n: string) => (n === "demo__echo" ? fakeMcp : undefined) } as unknown as ToolRegistry;
    expect(isHumanOnlyAsk(ask({ kind: "amendment", askScope: "amendment", tool: "demo__echo" }), registry)).toBe(true);
    expect(isHumanOnlyAsk(ask({ kind: "amendment", askScope: "amendment", tool: "mcp_call" }))).toBe(true);
    expect(isHumanOnlyAsk(ask({ kind: "amendment", askScope: "amendment", tool: "mcp_search" }))).toBe(true);
    expect(isHumanOnlyAsk(ask({ kind: "amendment", askScope: "amendment", tool: "gone__tool" }))).toBe(true);
    expect(isHumanOnlyAsk(ask({ kind: "amendment", askScope: "amendment", tool: "write_file", outsideRoot: false }))).toBe(false);
    expect(isHumanOnlyAsk(ask({ kind: "amendment", askScope: "amendment" }))).toBe(false);
  });

  test("agent and exec-policy cannot answer an MCP amendment ask; a person's yes runs it once", async () => {
    const f = await setupFixture("mcp-amend-human-", "build");
    try {
      for (const attempt of ["agent", "exec-policy"] as const) {
        const { session } = (await f.dispatcher.handle("sessions.create", { projectRoot: f.projectRoot, mode: "build" }, ownerCtx)) as {
          session: { sessionId: string };
        };
        const rec = f.sessions.get(session.sessionId)!;
        rec.envelopeRun = f.envRunId;
        await f.dispatcher.handle("prompt", { sessionId: session.sessionId, text: "hi" }, ownerCtx);
        await waitWaiting(f.sessions, session.sessionId);
        const pend = rec.turn!.pendingAsk!;
        expect(pend.kind).toBe("amendment");
        expect(pend.tool).toBe("demo__echo");
        const params = {
          sessionId: session.sessionId,
          askId: pend.askId,
          argHash: pend.argHash,
          decision: "once",
          ...(attempt === "exec-policy" ? { autoApprovedBy: "exec-policy" } : {}),
        };
        const callsBefore = callCount(f.logFile);
        const code = await errorCode(f.dispatcher.handle("approvals.respond", params, attempt === "agent" ? agentCtx : execCtx));
        expect(code).toBe(ERROR_CODES.forbidden_scope);
        expect(callCount(f.logFile)).toBe(callsBefore);
        expect(rec.turn?.phase).toBe("waiting");
        expect(rec.turn?.pendingAsk?.askId).toBe(pend.askId);

        const answered = await f.dispatcher.handle(
          "approvals.respond",
          { sessionId: session.sessionId, askId: pend.askId, argHash: pend.argHash, decision: "once" },
          ownerCtx,
        );
        expect(answered).toEqual({ accepted: true });
        await waitIdle(f.sessions, session.sessionId);
        expect(callCount(f.logFile)).toBe(callsBefore + 1);
      }
    } finally {
      await f.close();
    }
  });

  test("smart mode held MCP amendment refuses agent and exec-policy; a person's yes runs it once", async () => {
    const f = await setupFixture("mcp-amend-held-", "smart");
    try {
      const { session } = (await f.dispatcher.handle("sessions.create", { projectRoot: f.projectRoot, mode: "smart" }, ownerCtx)) as {
        session: { sessionId: string };
      };
      const rec = f.sessions.get(session.sessionId)!;
      rec.envelopeRun = f.envRunId;
      await f.dispatcher.handle("prompt", { sessionId: session.sessionId, text: "hi" }, ownerCtx);
      await waitIdle(f.sessions, session.sessionId);
      const listed = (await f.dispatcher.handle("held.list", { sessionId: session.sessionId }, ownerCtx)) as {
        held: Array<{ heldId: string; argHash: string; humanOnly: boolean }>;
      };
      expect(listed.held).toHaveLength(1);
      expect(listed.held[0]!.humanOnly).toBe(true);
      const held = listed.held[0]!;
      const yes = { sessionId: session.sessionId, answers: [{ heldId: held.heldId, argHash: held.argHash, decision: "yes" as const }] };
      const agentRes = (await f.dispatcher.handle("held.respond", yes, agentCtx)) as { results: Array<{ outcome: string }> };
      expect(agentRes.results[0]!.outcome).toBe("needs_human");
      const execRes = (await f.dispatcher.handle("held.respond", { ...yes, autoApprovedBy: "exec-policy" }, execCtx)) as {
        results: Array<{ outcome: string }>;
      };
      expect(execRes.results[0]!.outcome).toBe("needs_human");
      expect(callCount(f.logFile)).toBe(0);

      const humanRes = (await f.dispatcher.handle("held.respond", yes, ownerCtx)) as { results: Array<{ outcome: string }> };
      expect(humanRes.results[0]!.outcome).toBe("accepted");
      for (let i = 0; i < 300 && callCount(f.logFile) < 1; i++) await Bun.sleep(20);
      await waitIdle(f.sessions, session.sessionId);
      expect(callCount(f.logFile)).toBe(1);
    } finally {
      await f.close();
    }
  });

  test("unit and daemon: an always-ask-class tool stays human-only through an amendment", async () => {
    expect(heldNeedsHuman({ askKind: "amendment", askScope: "amendment", tool: "request_toolset", effectClass: "self_config" })).toBe(true);
    const f = await setupFixture("mcp-amend-alwaysask-", "build", {
      name: "request_toolset",
      args: { name: "web-test", reason: "probe" },
    });
    try {
      const registry = defaultCatalog().base;
      const baseAsk = { askId: "a", argHash: "h", proposalEventId: 1, kind: "amendment", askScope: "amendment" };
      expect(
        isHumanOnlyAsk({ ...baseAsk, tool: "request_toolset" }, registry, {
          args: { name: "web-test", reason: "probe" },
          projectRoot: f.projectRoot,
          stateDir: f.stateDir,
        }),
      ).toBe(true);
      expect(
        isHumanOnlyAsk({ ...baseAsk, tool: "web_fetch" }, registry, {
          args: { url: "https://example.invalid/" },
          projectRoot: f.projectRoot,
          stateDir: f.stateDir,
        }),
      ).toBe(false);

      const { session } = (await f.dispatcher.handle("sessions.create", { projectRoot: f.projectRoot, mode: "build" }, ownerCtx)) as {
        session: { sessionId: string };
      };
      const rec = f.sessions.get(session.sessionId)!;
      rec.envelopeRun = f.envRunId;
      await f.dispatcher.handle("prompt", { sessionId: session.sessionId, text: "hi" }, ownerCtx);
      await waitWaiting(f.sessions, session.sessionId);
      const pend = rec.turn!.pendingAsk!;
      expect(pend.kind).toBe("amendment");
      expect(pend.tool).toBe("request_toolset");
      const code = await errorCode(
        f.dispatcher.handle(
          "approvals.respond",
          { sessionId: session.sessionId, askId: pend.askId, argHash: pend.argHash, decision: "once" },
          agentCtx,
        ),
      );
      expect(code).toBe(ERROR_CODES.forbidden_scope);
      expect(rec.turn?.phase).toBe("waiting");

      const answered = await f.dispatcher.handle(
        "approvals.respond",
        { sessionId: session.sessionId, askId: pend.askId, argHash: pend.argHash, decision: "once" },
        ownerCtx,
      );
      expect(answered).toEqual({ accepted: true });
      await waitIdle(f.sessions, session.sessionId);
      const results = f.db
        .query("SELECT payload FROM events WHERE kind = 'tool.result' AND json_extract(payload, '$.tool') = 'request_toolset'")
        .all() as Array<{ payload: string }>;
      expect(results).toHaveLength(1);
    } finally {
      await f.close();
    }
  });
});
