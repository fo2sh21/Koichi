import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectLocal, type DaemonClient } from "../src/client/index.ts";
import { openLog } from "../src/core/event-log.ts";
import { fingerprint, generateKeyPair } from "../src/daemon/auth/handshake.ts";
import type { Credential } from "../src/daemon/auth/credential.ts";
import { activeTurnCount } from "../src/daemon/run-limit.ts";
import { countActiveGraphRuns } from "../src/daemon/runs-methods.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { scripted } from "./scripted-provider.ts";

const roots: string[] = [];
const savedKeyDir = process.env.KOICHI_KEY_DIR;
const savedSkillsHome = process.env.KOICHI_SKILLS_HOME;

afterAll(() => {
  if (savedKeyDir === undefined) delete process.env.KOICHI_KEY_DIR;
  else process.env.KOICHI_KEY_DIR = savedKeyDir;
  if (savedSkillsHome === undefined) delete process.env.KOICHI_SKILLS_HOME;
  else process.env.KOICHI_SKILLS_HOME = savedSkillsHome;
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const INFO = { name: "test", version: "0", kind: "human" } as const;
const AGENT_INFO = { name: "other-program", version: "0", kind: "agent" } as const;
const ALL_SCOPES = ["read", "operate", "approve", "admin"] as const;

function makeRoot(prefix: string): { base: string; root: string; stateDir: string; skillsHome: string } {
  const base = mkdtempSync(join(tmpdir(), prefix));
  roots.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  const skillsHome = join(base, "skills");
  for (const dir of [root, stateDir, skillsHome]) mkdirSync(dir, { recursive: true });
  process.env.KOICHI_KEY_DIR = join(base, "keys");
  process.env.KOICHI_SKILLS_HOME = skillsHome;
  return { base, root, stateDir, skillsHome };
}

async function startHub(providerFactory: () => Provider) {
  const dirs = makeRoot("lma-max-runs-");
  const db = openLog(":memory:");
  const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir: dirs.stateDir, db, providerFactory, pollMs: 10 });
  const admin = await connectLocal({ stateDir: dirs.stateDir }, INFO);
  const host = admin.hello["host"] as { daemonId: string; publicKey: string };
  return { ...dirs, db, daemon, admin, host };
}

function credentialFor(host: { daemonId: string; publicKey: string }, clientId: string, privateKey: string): Credential {
  return { daemonId: host.daemonId, clientId, privateKey, hostFingerprint: fingerprint(host.publicKey) };
}

async function addProgram(
  hub: Awaited<ReturnType<typeof startHub>>,
  name: string,
  maxRuns: number,
): Promise<{ clientId: string; connections: DaemonClient[] }> {
  const keys = generateKeyPair();
  const added = await hub.admin.request<{ client: { clientId: string } }>("clients.add", {
    name,
    kind: "agent",
    scopes: [...ALL_SCOPES],
    publicKey: keys.publicKey,
    actsAsUser: true,
    maxRuns,
  });
  const credential = credentialFor(hub.host, added.client.clientId, keys.privateKey);
  const connections: DaemonClient[] = [];
  for (let i = 0; i < 2; i++) {
    connections.push(await connectLocal({ stateDir: hub.stateDir, credential }, AGENT_INFO));
  }
  return { clientId: added.client.clientId, connections };
}

async function closeHub(hub: Awaited<ReturnType<typeof startHub>>, connections: DaemonClient[]): Promise<void> {
  for (const c of connections) await c.close().catch(() => undefined);
  await hub.admin.close().catch(() => undefined);
  await hub.daemon.close();
  hub.db.close();
}

async function waitUntil(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function loopManifest(): GraphManifestSpec {
  return {
    id: "runs-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

async function rpcError(p: Promise<unknown>): Promise<{ code?: unknown; message: string }> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  if (err === null) throw new Error("expected an error");
  return { code: (err as { code?: unknown }).code, message: err instanceof Error ? err.message : String(err) };
}

function hangingProvider(): Provider {
  return {
    id: "hang",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    async *send(): AsyncIterable<StreamEvent> {
      await new Promise<never>(() => {});
      yield { type: "finish", reason: "stop" };
    },
  };
}

function gatedScript() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const provider = scripted(async () => {
    calls++;
    await gate;
    return { finalAnswer: "done", stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 };
  });
  return { provider, release: () => release(), calls: () => calls };
}

describe("connected program run limit", () => {
  test("runs.start shares the limit across two connections and frees it when the run ends", async () => {
    const hub = await startHub(hangingProvider);
    const program = await addProgram(hub, "limitedruns", 1);
    try {
      const first = await program.connections[0]!.request<{ runId: string }>("runs.start", {
        manifest: loopManifest(),
        mode: "build",
        projectRoot: hub.root,
      });
      await waitUntil("first run running", () => countActiveGraphRuns(hub.db, program.clientId) === 1);
      const refused = await rpcError(
        program.connections[1]!.request("runs.start", { manifest: loopManifest(), mode: "build", projectRoot: hub.root }),
      );
      expect(refused.code).toBe(ERROR_CODES.rate_limited);
      expect(refused.message).toMatch(/limit/i);
      expect(refused.message).toContain("1");
      expect(refused.message).toContain("limitedruns");

      await program.connections[0]!.request("runs.cancel", { runId: first.runId });
      await waitUntil("first run cleaned up", () => countActiveGraphRuns(hub.db, program.clientId) === 0);
      const ended = hub.db.query("SELECT payload FROM events WHERE run_id = ? AND kind = 'run.interrupted'").get(first.runId) as { payload: string };
      expect(JSON.parse(ended.payload)).toMatchObject({ program: "limitedruns" });
      const second = await program.connections[1]!.request<{ runId: string }>("runs.start", {
        manifest: loopManifest(),
        mode: "build",
        projectRoot: hub.root,
      });
      expect(typeof second.runId).toBe("string");
      await program.connections[1]!.request("runs.cancel", { runId: second.runId });
      await waitUntil("second run cleaned up", () => countActiveGraphRuns(hub.db, program.clientId) === 0);
    } finally {
      await closeHub(hub, program.connections);
    }
  });

  test("prompt is refused at the limit; steering a running turn is not, and the limit frees on finish", async () => {
    const dirs = makeRoot("lma-max-runs-turns-");
    const gated = gatedScript();
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir: dirs.stateDir, db, providerFactory: () => gated.provider, pollMs: 10 });
    const admin = await connectLocal({ stateDir: dirs.stateDir }, INFO);
    const host = admin.hello["host"] as { daemonId: string; publicKey: string };
    const hub = { ...dirs, db, daemon, admin, host };
    const program = await addProgram(hub, "limitedturns", 1);
    try {
      const s1 = (await program.connections[0]!.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot: hub.root, mode: "build" })).session.sessionId;
      const s2 = (await program.connections[0]!.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot: hub.root, mode: "build" })).session.sessionId;
      const first = await program.connections[0]!.request<{ disposition: string; turnId: string }>("prompt", { sessionId: s1, text: "first" });
      expect(first.disposition).toBe("started");
      await waitUntil("provider called", () => gated.calls() === 1);
      const refused = await rpcError(program.connections[1]!.request("prompt", { sessionId: s2, text: "second" }));
      expect(refused.code).toBe(ERROR_CODES.rate_limited);
      expect(refused.message).toMatch(/limit/i);
      expect(refused.message).toContain("1");
      expect(refused.message).toContain("limitedturns");

      const steer = await program.connections[1]!.request<{ sessionId: string }>("turn.steer", { sessionId: s1, text: "more" });
      expect(steer.sessionId).toBe(s1);
      gated.release();
      await waitUntil("all turns finished", () => activeTurnCount(daemon.sessions, program.clientId) === 0);
      const second = await program.connections[1]!.request<{ disposition: string; turnId: string }>("prompt", { sessionId: s2, text: "third" });
      expect(second.disposition).toBe("started");
      await waitUntil("third turn finished", () => activeTurnCount(daemon.sessions, program.clientId) === 0);
    } finally {
      await closeHub(hub, program.connections);
    }
  });

  test("answering a paused running turn is never refused", async () => {
    const dirs = makeRoot("lma-max-runs-answer-");
    const provider = scripted((turn) =>
      turn === 0
        ? {
            proposals: [{ tool: "ask_user", args: { question: "Which option?", options: ["A", "B"] } }],
            stopReason: "continue" as const,
            tokensIn: 1,
            tokensOut: 1,
          }
        : { finalAnswer: "picked", stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 },
    );
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir: dirs.stateDir, db, providerFactory: () => provider, pollMs: 10 });
    const admin = await connectLocal({ stateDir: dirs.stateDir }, INFO);
    const host = admin.hello["host"] as { daemonId: string; publicKey: string };
    const hub = { ...dirs, db, daemon, admin, host };
    const program = await addProgram(hub, "limitedanswer", 1);
    const feed = program.connections[0]!.notifications()[Symbol.asyncIterator]();
    try {
      const s1 = (await program.connections[0]!.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot: hub.root, mode: "build" })).session.sessionId;
      await program.connections[0]!.request("sessions.subscribe", { sessionId: s1 });
      const started = await program.connections[0]!.request<{ disposition: string; turnId: string }>("prompt", { sessionId: s1, text: "decide" });
      expect(started.disposition).toBe("started");
      let askId = "";
      for (;;) {
        const next = await feed.next();
        if (next.done) throw new Error("notification feed ended");
        const n = next.value;
        if (n.method !== "event") continue;
        const item = n.params["item"] as { turnId?: string; type?: string; askId?: string };
        if (item.turnId !== started.turnId) continue;
        if (item.type === "ask.opened") {
          askId = item.askId ?? "";
          break;
        }
        if (item.type === "turn.ended") throw new Error("turn ended before asking");
      }
      const answered = await program.connections[1]!.request<{ accepted: boolean }>("askUser.respond", { sessionId: s1, askId, answer: "B" });
      expect(answered.accepted).toBe(true);
      await waitUntil("answered turn finished", () => activeTurnCount(daemon.sessions, program.clientId) === 0);
    } finally {
      await feed.return?.();
      await closeHub(hub, program.connections);
    }
  });
});
