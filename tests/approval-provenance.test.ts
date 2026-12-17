import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { ClientStore } from "../src/daemon/auth/client-store.ts";
import {
  clientProofPayload,
  fingerprint,
  generateKeyPair,
  newNonce,
  sign,
} from "../src/daemon/auth/handshake.ts";
import { fileKeyBackend } from "../src/daemon/auth/key-store.ts";
import { type Credential } from "../src/daemon/auth/credential.ts";
import { startDaemon } from "../src/daemon/server.ts";
import type { Provider } from "../src/providers/types.ts";
import { EXIT_CODES, runExec, type ExecIO } from "../src/runtime/exec/exec.ts";
import { scripted } from "./scripted-provider.ts";
import { attach, createSession, dial, initialize, type RpcClient } from "./daemon-rpc.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function makeDirs(prefix: string): { base: string; root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir };
}

function seedSelfConfig(root: string): void {
  const dir = join(root, ".vscode");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ note: "seed" }));
}

function readSettings(): { tool: string; args: unknown } {
  return { tool: "read_file", args: { path: ".vscode/settings.json" } };
}

function writeSettings(version: string): { tool: string; args: unknown } {
  return { tool: "write_file", args: { path: ".vscode/settings.json", content: JSON.stringify({ note: version }) } };
}

function selfConfigProvider(): Provider {
  return scripted((turn) => {
    if (turn === 0) return { proposals: [readSettings()], stopReason: "continue", tokensIn: 1, tokensOut: 1 };
    if (turn < 3) return { proposals: [writeSettings(`v${turn}`)], stopReason: "continue", tokensIn: 1, tokensOut: 1 };
    return { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 };
  });
}

interface Setup {
  daemon: Awaited<ReturnType<typeof startDaemon>>;
  client: RpcClient;
  db: ReturnType<typeof openLog>;
  root: string;
}

async function setup(factory: () => Provider, root: string, stateDir: string): Promise<Setup> {
  const db = openLog(":memory:");
  const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: factory, pollMs: 25 });
  const client = attach(await dial(daemon.endpoint));
  await initialize(client);
  return { daemon, client, db, root };
}

async function nextAsk(client: RpcClient, turnId: string): Promise<{ askId: string; argHash: string }> {
  for (;;) {
    const n = await client.notif();
    if (n.method !== "event") continue;
    const item = n.params["item"] as Record<string, unknown>;
    if (item["turnId"] !== turnId) continue;
    if (item["type"] === "ask.opened") {
      return { askId: item["askId"] as string, argHash: (item["argHash"] as string) ?? "" };
    }
    if (item["type"] === "turn.ended") throw new Error(`turn ended before any ask opened: ${JSON.stringify(item)}`);
  }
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

async function agentClient(daemon: Awaited<ReturnType<typeof startDaemon>>, base: string, db: ReturnType<typeof openLog>): Promise<{ rpc: RpcClient; cred: Credential }> {
  const kp = generateKeyPair();
  const { store } = ClientStore.load(base, db);
  const rec = store.pair(db, { name: "prov-agent", kind: "agent", scopes: ["read", "operate", "approve"], publicKey: kp.publicKey });
  const daemonId = readFileSync(join((daemon as unknown as { stateDir: string }).stateDir ?? base, "daemon-id"), "utf8").trim();
  const rpc = attach(await dial(daemon.endpoint));
  const nonce = newNonce();
  rpc.call(
    "initialize",
    { protocolVersion: { min: 1, max: 1 }, client: { name: "prov-agent", version: "0", kind: "agent" }, capabilities: [], nonce },
    1,
  );
  const hello = await rpc.reply();
  const result = hello["result"] as { challenge: string; host: { fingerprint: string } };
  const hostPub = readFileSync(join((daemon as unknown as { stateDir: string }).stateDir ?? base, "host.pub"), "utf8").trim();
  const cred: Credential = { daemonId, clientId: rec.clientId, privateKey: kp.privateKey, hostFingerprint: fingerprint(hostPub) };
  rpc.call(
    "authenticate",
    {
      clientId: cred.clientId,
      signature: sign(
        cred.privateKey,
        clientProofPayload({ challenge: result.challenge, clientNonce: nonce, hostFingerprint: cred.hostFingerprint, clientId: cred.clientId }),
      ),
    },
    2,
  );
  const authed = await rpc.reply();
  if (!("result" in authed)) throw new Error(`agent authenticate failed: ${JSON.stringify(authed["error"])}`);
  return { rpc, cred };
}

function approvalAnswered(db: ReturnType<typeof openLog>): Array<{ askId: string; decision: string; provenance: Record<string, unknown>; runId: string }> {
  const out: Array<{ askId: string; decision: string; provenance: Record<string, unknown>; runId: string }> = [];
  const runIds = db.query("select distinct run_id as runId from events").all() as Array<{ runId: string }>;
  for (const { runId } of runIds) {
    for (const e of readRun(db, runId)) {
      if (e.kind !== "approval.answered") continue;
      const payload = JSON.parse(e.payload) as { askId: string; decision: string; provenance: Record<string, unknown> };
      out.push({ ...payload, runId });
    }
  }
  return out;
}

describe("approval provenance", () => {
  test("human answers log approval.answered with human client provenance", async () => {
    const { root, stateDir } = makeDirs("lma-prov-human-");
    seedSelfConfig(root);
    const { daemon, client, db } = await setup(() => selfConfigProvider(), root, stateDir);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "update the config" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      const first = await nextAsk(client, turnId);
      client.call("approvals.respond", { sessionId, askId: first.askId, argHash: first.argHash, decision: "once" }, 5);
      expect(await client.reply()).toMatchObject({ result: { accepted: true } });
      const second = await nextAsk(client, turnId);
      client.call("approvals.respond", { sessionId, askId: second.askId, argHash: second.argHash, decision: "once" }, 6);
      expect(await client.reply()).toMatchObject({ result: { accepted: true } });
      const items = await collectToEnd(client, turnId);
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      const answers = approvalAnswered(db);
      expect(answers).toHaveLength(2);
      expect(answers.map((a) => a.askId)).toEqual([first.askId, second.askId]);
      for (const a of answers) {
        expect(a.decision).toBe("once");
        expect(a.provenance).toMatchObject({ kind: "human", human: true });
        expect(typeof a.provenance["clientId"]).toBe("string");
        expect(typeof a.provenance["channel"]).toBe("string");
        expect(a.provenance["autoApprovedBy"]).toBeUndefined();
      }
    } finally {
      client.close();
      await daemon.close();
      db.close();
    }
  });

  test("an agent answer to a human-only ask is refused and the ask stays open", async () => {
    const { base, root, stateDir } = makeDirs("lma-prov-agent-");
    seedSelfConfig(root);
    const humanKp = generateKeyPair();
    const agentKp = generateKeyPair();
    const db = openLog(":memory:");
    const { store } = ClientStore.load(stateDir, db);
    const humanRec = store.pair(db, { name: "prov-human", kind: "human", scopes: ["read", "operate", "approve", "admin"], publicKey: humanKp.publicKey });
    const agentRec = store.pair(db, { name: "prov-agent", kind: "agent", scopes: ["read", "operate", "approve"], publicKey: agentKp.publicKey });
    const daemon = await startDaemon({ catalog: defaultCatalog(),
      stateDir,
      db,
      providerFactory: () => selfConfigProvider(),
      pollMs: 25,
      requireAuth: true,
      keyBackend: fileKeyBackend(join(stateDir, "keys")),
    });
    const human = attach(await dial(daemon.endpoint));
    const rpc = attach(await dial(daemon.endpoint));
    async function handshake(client: RpcClient, name: string, kind: string, clientId: string, privateKey: string, idBase: number): Promise<void> {
      const daemonId = readFileSync(join(stateDir, "daemon-id"), "utf8").trim();
      const hostPub = readFileSync(join(stateDir, "host.pub"), "utf8").trim();
      const cred: Credential = { daemonId, clientId, privateKey, hostFingerprint: fingerprint(hostPub) };
      const nonce = newNonce();
      client.call(
        "initialize",
        { protocolVersion: { min: 1, max: 1 }, client: { name, version: "0", kind }, capabilities: [], nonce },
        idBase,
      );
      const hello = await client.reply();
      const challenge = (hello["result"] as { challenge: string }).challenge;
      client.call(
        "authenticate",
        {
          clientId: cred.clientId,
          signature: sign(
            cred.privateKey,
            clientProofPayload({ challenge, clientNonce: nonce, hostFingerprint: cred.hostFingerprint, clientId: cred.clientId }),
          ),
        },
        idBase + 1,
      );
      expect(await client.reply()).toMatchObject({ result: { clientId } });
    }
    try {
      await handshake(human, "prov-human", "human", humanRec.clientId, humanKp.privateKey, 1);
      await handshake(rpc, "prov-agent", "agent", agentRec.clientId, agentKp.privateKey, 1);
      const sessionId = await createSession(human, 10, root, "build");
      human.call("sessions.subscribe", { sessionId }, 11);
      await human.reply();
      human.call("prompt", { sessionId, text: "update the config" }, 12);
      const turnId = ((await human.reply())["result"] as { turnId: string }).turnId;
      const first = await nextAsk(human, turnId);
      human.call("approvals.respond", { sessionId, askId: first.askId, argHash: first.argHash, decision: "once" }, 13);
      expect(await human.reply()).toMatchObject({ result: { accepted: true } });
      const second = await nextAsk(human, turnId);
      rpc.call("approvals.respond", { sessionId, askId: second.askId, argHash: second.argHash, decision: "once" }, 3);
      const refused = await rpc.reply();
      expect((refused["error"] as { code: number }).code).toBe(-32002);
      expect((refused["error"] as { message: string }).message).toContain("human");
      human.call("approvals.respond", { sessionId, askId: second.askId, argHash: second.argHash, decision: "once" }, 14);
      expect(await human.reply()).toMatchObject({ result: { accepted: true } });
      const items = await collectToEnd(human, turnId);
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      const answers = approvalAnswered(db);
      expect(answers).toHaveLength(2);
      expect(answers.every((a) => (a.provenance as { human: boolean }).human)).toBe(true);
      expect(answers.every((a) => (a.provenance as { kind: string }).kind === "human")).toBe(true);
    } finally {
      rpc.close();
      human.close();
      await daemon.close();
      db.close();
    }
  });

  test("ask_user answers are accepted from an agent with agent provenance", async () => {
    const { root, stateDir } = makeDirs("lma-prov-askuser-");
    const provider = scripted((turn) =>
      turn === 0
        ? { proposals: [{ tool: "ask_user", args: { question: "Which option?", options: ["A", "B"] } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
        : { finalAnswer: "picked!", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const { daemon, client, db } = await setup(() => provider, root, stateDir);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "decide" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      const ask = await nextAsk(client, turnId);
      client.call("askUser.respond", { sessionId, askId: ask.askId, answer: "B", via: "cli:prompt" }, 5);
      expect(await client.reply()).toMatchObject({ result: { accepted: true } });
      const items = await collectToEnd(client, turnId);
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      const answers = approvalAnswered(db);
      expect(answers).toHaveLength(1);
      expect(answers[0].decision).toBe("answered");
      expect(answers[0].provenance).toMatchObject({ human: true, via: "cli:prompt" });
    } finally {
      client.close();
      await daemon.close();
      db.close();
    }
  });

  test("auto sessions need the approve scope only for non-humans", async () => {
    const { root, stateDir } = makeDirs("lma-prov-auto-");
    const humanKp = generateKeyPair();
    const agentKp = generateKeyPair();
    const db = openLog(":memory:");
    const { store } = ClientStore.load(stateDir, db);
    const humanRec = store.pair(db, { name: "prov-human", kind: "human", scopes: ["read", "operate", "approve", "admin"], publicKey: humanKp.publicKey });
    const agentRec = store.pair(db, { name: "prov-agent", kind: "agent", scopes: ["read", "operate"], publicKey: agentKp.publicKey });
    const daemon = await startDaemon({ catalog: defaultCatalog(),
      stateDir,
      db,
      providerFactory: () => scripted([]),
      pollMs: 25,
      requireAuth: true,
      keyBackend: fileKeyBackend(join(stateDir, "keys")),
    });
    const human = attach(await dial(daemon.endpoint));
    const agent = attach(await dial(daemon.endpoint));
    async function handshake(client: RpcClient, name: string, kind: string, clientId: string, privateKey: string): Promise<void> {
      const daemonId = readFileSync(join(stateDir, "daemon-id"), "utf8").trim();
      const hostPub = readFileSync(join(stateDir, "host.pub"), "utf8").trim();
      const nonce = newNonce();
      client.call(
        "initialize",
        { protocolVersion: { min: 1, max: 1 }, client: { name, version: "0", kind }, capabilities: [], nonce },
        1,
      );
      const challenge = ((await client.reply())["result"] as { challenge: string }).challenge;
      client.call(
        "authenticate",
        {
          clientId,
          signature: sign(
            privateKey,
            clientProofPayload({ challenge, clientNonce: nonce, hostFingerprint: fingerprint(hostPub), clientId }),
          ),
        },
        2,
      );
      expect(await client.reply()).toMatchObject({ result: { clientId } });
    }
    try {
      await handshake(human, "prov-human", "human", humanRec.clientId, humanKp.privateKey);
      await handshake(agent, "prov-agent", "agent", agentRec.clientId, agentKp.privateKey);
      human.call("sessions.create", { projectRoot: root, mode: "auto" }, 3);
      expect(await human.reply()).toMatchObject({ result: { session: expect.anything() } });
      agent.call("sessions.create", { projectRoot: root, mode: "auto" }, 3);
      const refusedCreate = await agent.reply();
      expect((refusedCreate["error"] as { code: number }).code).toBe(-32002);
      human.call("sessions.create", { projectRoot: root, mode: "build" }, 4);
      const buildSession = ((await human.reply())["result"] as { session: { sessionId: string } }).session.sessionId;
      agent.call("sessions.setMode", { sessionId: buildSession, mode: "auto", confirm: true }, 4);
      const refusedMode = await agent.reply();
      expect((refusedMode["error"] as { code: number }).code).toBe(-32002);
    } finally {
      human.close();
      agent.close();
      await daemon.close();
      db.close();
    }
  });

  test("exec --approve tools leaves a human-only ask paused with a human-required line", async () => {
    const { root, stateDir } = makeDirs("lma-prov-exec-");
    seedSelfConfig(root);
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db: openLog(":memory:"), providerFactory: () => selfConfigProvider(), pollMs: 10 });
    const out: string[] = [];
    const err: string[] = [];
    const io: ExecIO = { stdout: (s) => out.push(s), stderr: (s) => err.push(s) };
    try {
      const code = await runExec(["--project-root", root, "--state-dir", stateDir, "--approve", "tools", "update the config"], io);
      expect(code).toBe(EXIT_CODES.NEEDS_APPROVAL);
      expect(err.join("")).toContain("human approval required");
      expect(out.join("")).toBe("");
    } finally {
      await daemon.close();
    }
  });
});
