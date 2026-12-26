import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connectLocal, type DaemonClient } from "../src/client/index.ts";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog } from "../src/core/event-log.ts";
import { fingerprint, generateKeyPair } from "../src/daemon/auth/handshake.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const MARKER_FIXTURE = resolve(import.meta.dir, "fixtures/mcp/proof-h-marker.mjs");
const INFO = { name: "test", version: "0", kind: "human" } as const;

const dirs: string[] = [];
const prevUserConfig = process.env[USER_CONFIG_ENV];

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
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

function oneSearch(): Provider {
  let calls = 0;
  return {
    id: "fake",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    send(req) {
      if (req.toolNames.length === 0) {
        async function* textOnly(): AsyncIterable<StreamEvent> {
          yield { type: "text", delta: JSON.stringify({ tools: [] }) };
          yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
          yield { type: "finish", reason: "stop" };
        }
        return textOnly();
      }
      const first = calls++ === 0;
      async function* stream(): AsyncIterable<StreamEvent> {
        if (first) {
          yield { type: "tool_call", index: 0, id: "tc-1", name: "mcp_search", args: { server: "demo" } };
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

async function waitForEvent(
  feed: AsyncIterator<{ method: string; params: unknown }>,
  sessionId: string,
  pred: (item: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const { value, done } = await feed.next();
    if (done) throw new Error("event stream ended early");
    if (value.method !== "event") continue;
    const p = value.params as { sessionId?: string; item?: Record<string, unknown> };
    if (p.sessionId === sessionId && p.item && pred(p.item)) return p.item;
  }
  throw new Error("timed out waiting for event");
}

interface Env {
  root: string;
  stateDir: string;
  projectRoot: string;
  marker: string;
  db: ReturnType<typeof openLog>;
  daemon: Awaited<ReturnType<typeof startDaemon>>;
  person: DaemonClient;
  clients: DaemonClient[];
}

async function setup(prefix: string): Promise<Env> {
  const root = tempDir(prefix);
  const stateDir = join(root, "state");
  const projectRoot = join(root, "project");
  const userPath = join(root, "config.json");
  const marker = join(root, "demo.marker");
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
    providerFactory: () => oneSearch(),
  });
  const person = await connectLocal({ stateDir }, INFO);
  return { root, stateDir, projectRoot, marker, db, daemon, person, clients: [person] };
}

async function close(env: Env): Promise<void> {
  for (const c of env.clients) await c.close().catch(() => undefined);
  await env.daemon.close();
  env.db.close();
}

function rejectedOutcomes(db: ReturnType<typeof openLog>, askId: string): string[] {
  const rows = db.query("SELECT payload FROM events WHERE kind = 'approval.rejected'").all() as { payload: string }[];
  return rows
    .map((r) => JSON.parse(r.payload) as { askId?: string; outcome?: string })
    .filter((p) => p.askId === askId)
    .map((p) => String(p.outcome));
}

async function openServerAsk(env: Env, mode: "build" | "smart"): Promise<{ sessionId: string; askId: string; argHash: string }> {
  const { session } = await env.person.request<{ session: { sessionId: string } }>("sessions.create", {
    projectRoot: env.projectRoot,
    mode,
    attended: true,
  });
  const sessionId = session.sessionId;
  await env.person.request("sessions.subscribe", { sessionId });
  const feed = env.person.notifications()[Symbol.asyncIterator]();
  await env.person.request("prompt", { sessionId, text: "search demo" });
  if (mode === "build") {
    const ask = await waitForEvent(feed, sessionId, (i) => i["type"] === "ask.opened");
    expect(String(ask["title"])).toContain("mcp-server demo");
    return { sessionId, askId: String(ask["askId"]), argHash: String(ask["argHash"]) };
  }
  await waitForEvent(feed, sessionId, (i) => i["type"] === "turn.ended");
  const { held } = await env.person.request<{ held: Array<{ heldId: string; argHash: string; tool: string; state: string }> }>("held.list", { sessionId });
  const serverCard = held.find((h) => h.tool === "mcp_search" && h.state === "waiting");
  expect(serverCard).toBeDefined();
  return { sessionId, askId: serverCard!.heldId, argHash: serverCard!.argHash };
}

afterEach(() => {
  if (prevUserConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = prevUserConfig;
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("outside item approval needs a person's admin client", () => {
  test("(a) approvals.respond: an agent client with admin scope cannot approve an mcp-server card", async () => {
    const env = await setup("mcp-gate-a-");
    try {
      const agent = await addClient(env.stateDir, env.person, "admin-bot", "agent", ["read", "operate", "approve", "admin"]);
      env.clients.push(agent);
      const ask = await openServerAsk(env, "build");
      const err = await agent
        .request("approvals.respond", { sessionId: ask.sessionId, askId: ask.askId, argHash: ask.argHash, decision: "once" })
        .catch((e) => e as { code?: number });
      expect((err as { code?: number }).code).toBe(ERROR_CODES.forbidden_scope);
      expect(rejectedOutcomes(env.db, ask.askId)).toEqual(["needs_human_admin"]);
      expect(existsSync(env.marker)).toBe(false);
      expect(new OutsideApprovals(env.stateDir).latest("mcp-server", "demo")).toBeNull();
    } finally {
      await close(env);
    }
  }, 20_000);

  test("(b) approvals.respond: a human client without admin scope cannot approve an mcp-server card", async () => {
    const env = await setup("mcp-gate-b-");
    try {
      const plain = await addClient(env.stateDir, env.person, "plain-person", "human", ["read", "operate", "approve"]);
      env.clients.push(plain);
      const ask = await openServerAsk(env, "build");
      const err = await plain
        .request("approvals.respond", { sessionId: ask.sessionId, askId: ask.askId, argHash: ask.argHash, decision: "once" })
        .catch((e) => e as { code?: number });
      expect((err as { code?: number }).code).toBe(ERROR_CODES.forbidden_scope);
      expect(rejectedOutcomes(env.db, ask.askId)).toEqual(["needs_human_admin"]);
      expect(existsSync(env.marker)).toBe(false);
      expect(new OutsideApprovals(env.stateDir).latest("mcp-server", "demo")).toBeNull();
    } finally {
      await close(env);
    }
  }, 20_000);

  test("(a) held.respond: an agent client with admin scope cannot approve a held mcp-server card", async () => {
    const env = await setup("mcp-gate-held-a-");
    try {
      const agent = await addClient(env.stateDir, env.person, "admin-bot", "agent", ["read", "operate", "approve", "admin"]);
      env.clients.push(agent);
      const held = await openServerAsk(env, "smart");
      const res = await agent.request<{ results: Array<{ heldId: string; outcome: string }> }>("held.respond", {
        sessionId: held.sessionId,
        answers: [{ heldId: held.askId, argHash: held.argHash, decision: "yes" }],
      });
      expect(res.results).toEqual([{ heldId: held.askId, outcome: "needs_human" }]);
      expect(rejectedOutcomes(env.db, held.askId)).toEqual(["needs_human"]);
      expect(existsSync(env.marker)).toBe(false);
      expect(new OutsideApprovals(env.stateDir).latest("mcp-server", "demo")).toBeNull();
    } finally {
      await close(env);
    }
  }, 20_000);

  test("(b) held.respond: a human client without admin scope cannot approve a held mcp-server card", async () => {
    const env = await setup("mcp-gate-held-b-");
    try {
      const plain = await addClient(env.stateDir, env.person, "plain-person", "human", ["read", "operate", "approve"]);
      env.clients.push(plain);
      const held = await openServerAsk(env, "smart");
      const res = await plain.request<{ results: Array<{ heldId: string; outcome: string }> }>("held.respond", {
        sessionId: held.sessionId,
        answers: [{ heldId: held.askId, argHash: held.argHash, decision: "yes" }],
      });
      expect(res.results).toEqual([{ heldId: held.askId, outcome: "needs_human" }]);
      expect(rejectedOutcomes(env.db, held.askId)).toEqual(["needs_human"]);
      expect(existsSync(env.marker)).toBe(false);
      expect(new OutsideApprovals(env.stateDir).latest("mcp-server", "demo")).toBeNull();
    } finally {
      await close(env);
    }
  }, 20_000);

  test("a person with admin scope can still approve a held mcp-server card", async () => {
    const env = await setup("mcp-gate-held-ok-");
    try {
      const admin = await addClient(env.stateDir, env.person, "owner-admin", "human", ["read", "operate", "approve", "admin"]);
      env.clients.push(admin);
      const held = await openServerAsk(env, "smart");
      const res = await admin.request<{ results: Array<{ heldId: string; outcome: string }> }>("held.respond", {
        sessionId: held.sessionId,
        answers: [{ heldId: held.askId, argHash: held.argHash, decision: "yes" }],
      });
      expect(res.results).toEqual([{ heldId: held.askId, outcome: "accepted" }]);
      const deadline = Date.now() + 10_000;
      while (!existsSync(env.marker) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      expect(existsSync(env.marker)).toBe(true);
      expect(new OutsideApprovals(env.stateDir).latest("mcp-server", "demo")).not.toBeNull();
    } finally {
      await close(env);
    }
  }, 20_000);
});
