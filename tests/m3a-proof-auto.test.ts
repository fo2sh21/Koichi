import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { ClientStore } from "../src/daemon/auth/client-store.ts";
import { clientProofPayload, fingerprint, generateKeyPair, newNonce, sign } from "../src/daemon/auth/handshake.ts";
import { fileKeyBackend } from "../src/daemon/auth/key-store.ts";
import type { Credential } from "../src/daemon/auth/credential.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { scripted } from "./scripted-provider.ts";
import { attach, createSession, dial, initialize as initRpc, type RpcClient } from "./daemon-rpc.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(prefix: string): { base: string; root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir };
}

async function authedClient(
  stateDir: string,
  endpoint: string,
  name: string,
  kind: string,
  clientId: string,
  privateKey: string,
): Promise<RpcClient> {
  const daemonId = readFileSync(join(stateDir, "daemon-id"), "utf8").trim();
  const hostPub = readFileSync(join(stateDir, "host.pub"), "utf8").trim();
  const cred: Credential = { daemonId, clientId, privateKey, hostFingerprint: fingerprint(hostPub) };
  const rpc = attach(await dial(endpoint));
  const nonce = newNonce();
  rpc.call(
    "initialize",
    { protocolVersion: { min: 1, max: 1 }, client: { name, version: "0", kind }, capabilities: [], nonce },
    1,
  );
  const hello = await rpc.reply();
  const challenge = (hello["result"] as { challenge: string }).challenge;
  rpc.call(
    "authenticate",
    {
      clientId: cred.clientId,
      signature: sign(
        cred.privateKey,
        clientProofPayload({ challenge, clientNonce: nonce, hostFingerprint: cred.hostFingerprint, clientId: cred.clientId }),
      ),
    },
    2,
  );
  const authed = await rpc.reply();
  if (!("result" in authed)) throw new Error(`authenticate failed: ${JSON.stringify(authed["error"])}`);
  return rpc;
}

async function collectToEnd(client: RpcClient, turnId: string): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  for (;;) {
    const n = await client.notif();
    if (n.method !== "event") continue;
    const item = n.params["item"] as Record<string, unknown>;
    if (item["turnId"] !== turnId) continue;
    items.push(item);
    if (item["type"] === "turn.ended") return items;
  }
}

function toolApprovals(db: ReturnType<typeof openLog>): Array<Record<string, unknown>> {
  const out: Record<string, unknown>[] = [];
  const runIds = db.query("select distinct run_id as runId from events").all() as Array<{ runId: string }>;
  for (const { runId } of runIds) {
    for (const e of readRun(db, runId)) {
      if (e.kind !== "tool.approved") continue;
      out.push(JSON.parse(e.payload) as Record<string, unknown>);
    }
  }
  return out;
}

describe("m3a proofs: identical verdicts for human and agent callers in auto sessions", () => {
  test("kernel-denied key write refused for both; in-root write succeeds for both", async () => {
    const { root, stateDir } = scratch("lma-m3a-autoverd-");
    const keyDir = join(stateDir, "keys");
    const keyFile = join(keyDir, "agent.key");
    const humanKp = generateKeyPair();
    const agentKp = generateKeyPair();
    const db = openLog(":memory:");
    const { store } = ClientStore.load(stateDir, db);
    const humanRec = store.pair(db, { name: "proof-human", kind: "human", scopes: ["read", "operate", "approve", "admin"], publicKey: humanKp.publicKey });
    const agentRec = store.pair(db, { name: "proof-agent", kind: "agent", scopes: ["read", "operate", "approve"], publicKey: agentKp.publicKey });
    const daemon = await startDaemon({ catalog: defaultCatalog(),
      stateDir,
      db,
      providerFactory: () => scripted([]),
      pollMs: 25,
      requireAuth: true,
      keyBackend: fileKeyBackend(keyDir),
    });
    const savedKeyDir = process.env.KOICHI_KEY_DIR;
    process.env.KOICHI_KEY_DIR = keyDir;
    try {
      const human = await authedClient(stateDir, daemon.endpoint, "proof-human", "human", humanRec.clientId, humanKp.privateKey);
      const agent = await authedClient(stateDir, daemon.endpoint, "proof-agent", "agent", agentRec.clientId, agentKp.privateKey);
      try {
        const humanSession = await createSession(human, 10, root, "auto");
        const agentSession = await createSession(agent, 10, root, "auto");
        async function filesWrite(client: RpcClient, id: number, sessionId: string, path: string, content: string): Promise<Record<string, unknown>> {
          client.call("files.write", { sessionId, path, content }, id);
          return client.reply();
        }
        const humanDenied = await filesWrite(human, 11, humanSession, keyFile, "x");
        const agentDenied = await filesWrite(agent, 11, agentSession, keyFile, "x");
        expect(humanDenied["error"]).toBeDefined();
        expect(agentDenied["error"]).toBeDefined();
        expect((agentDenied["error"] as { code: number }).code).toBe((humanDenied["error"] as { code: number }).code);
        expect((agentDenied["error"] as { message: string }).message).toBe((humanDenied["error"] as { message: string }).message);
        const humanOk = await filesWrite(human, 12, humanSession, "human.txt", "same");
        const agentOk = await filesWrite(agent, 12, agentSession, "agent.txt", "same");
        expect(humanOk["result"]).toMatchObject({ sessionId: humanSession, path: "human.txt" });
        expect(agentOk["result"]).toMatchObject({ sessionId: agentSession, path: "agent.txt" });
        expect(existsSync(join(root, "human.txt"))).toBe(true);
        expect(existsSync(join(root, "agent.txt"))).toBe(true);
      } finally {
        human.close();
        agent.close();
      }
    } finally {
      if (savedKeyDir === undefined) delete process.env.KOICHI_KEY_DIR;
      else process.env.KOICHI_KEY_DIR = savedKeyDir;
      await daemon.close();
      db.close();
    }
  });
});

describe("m3a proofs: auto turns run without asking and log auto approval", () => {
  test("self-config and outside-root writes complete with no ask.opened and no approval.answered", async () => {
    const { base, root, stateDir } = scratch("lma-m3a-autorun-");
    const outside = join(base, "outside.txt");
    const provider = scripted((turn) =>
      turn === 0
        ? {
            proposals: [
              { tool: "write_file", args: { path: ".vscode/settings.json", content: JSON.stringify({ note: "auto" }) } },
              { tool: "write_file", args: { path: outside, content: "outside" } },
            ],
            stopReason: "continue",
            tokensIn: 1,
            tokensOut: 1,
          }
        : { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: () => provider, pollMs: 25 });
    const client = attach(await dial(daemon.endpoint));
    await initRpc(client);
    try {
      const sessionId = await createSession(client, 2, root, "auto");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "set things up" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      const items = await collectToEnd(client, turnId);
      expect(items.some((i) => i["type"] === "ask.opened")).toBe(false);
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(existsSync(join(root, ".vscode", "settings.json"))).toBe(true);
      expect(existsSync(outside)).toBe(true);
      const runIds = db.query("select distinct run_id as runId from events").all() as Array<{ runId: string }>;
      let answered = 0;
      for (const { runId } of runIds) {
        for (const e of readRun(db, runId)) {
          if (e.kind === "approval.answered") answered += 1;
        }
      }
      expect(answered).toBe(0);
      const approved = toolApprovals(db);
      expect(approved.length).toBeGreaterThan(0);
      for (const a of approved) expect(a["autoApprovedBy"]).toBe("auto-tier");
    } finally {
      client.close();
      await daemon.close();
      db.close();
    }
  });
});

describe("m3a proofs: switching to auto needs the approve scope and is logged", () => {
  test("unprivileged agent refused; privileged switch emits session.mode_changed", async () => {
    const { root, stateDir } = scratch("lma-m3a-autoswitch-");
    const humanKp = generateKeyPair();
    const agentKp = generateKeyPair();
    const db = openLog(":memory:");
    const { store } = ClientStore.load(stateDir, db);
    const humanRec = store.pair(db, { name: "proof-human", kind: "human", scopes: ["read", "operate", "approve", "admin"], publicKey: humanKp.publicKey });
    const agentRec = store.pair(db, { name: "proof-agent", kind: "agent", scopes: ["read", "operate"], publicKey: agentKp.publicKey });
    const daemon = await startDaemon({ catalog: defaultCatalog(),
      stateDir,
      db,
      providerFactory: () => scripted([]),
      pollMs: 25,
      requireAuth: true,
      keyBackend: fileKeyBackend(join(stateDir, "keys")),
    });
    try {
      const human = await authedClient(stateDir, daemon.endpoint, "proof-human", "human", humanRec.clientId, humanKp.privateKey);
      const agent = await authedClient(stateDir, daemon.endpoint, "proof-agent", "agent", agentRec.clientId, agentKp.privateKey);
      try {
        const sessionId = await createSession(human, 10, root, "build");
        agent.call("sessions.setMode", { sessionId, mode: "auto" }, 11);
        const missingConfirm = await agent.reply();
        expect((missingConfirm["error"] as { code: number }).code).toBe(-32005);
        agent.call("sessions.setMode", { sessionId, mode: "auto", confirm: true }, 12);
        const refused = await agent.reply();
        expect((refused["error"] as { code: number }).code).toBe(-32002);
        human.call("sessions.setMode", { sessionId, mode: "auto", confirm: true }, 11);
        expect(await human.reply()).toMatchObject({ result: { sessionId, mode: "auto" } });
        const rows = db.query("select payload as p from events where kind = 'session.mode_changed'").all() as Array<{ p: string }>;
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.some((r) => (JSON.parse(r.p) as { mode?: string }).mode === "auto")).toBe(true);
      } finally {
        human.close();
        agent.close();
      }
    } finally {
      await daemon.close();
      db.close();
    }
  });
});
