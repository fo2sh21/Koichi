import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { ClientStore } from "../src/daemon/auth/client-store.ts";
import { clientProofPayload, fingerprint, generateKeyPair, newNonce, sign } from "../src/daemon/auth/handshake.ts";
import { fileKeyBackend } from "../src/daemon/auth/key-store.ts";
import type { Credential } from "../src/daemon/auth/credential.ts";
import { resolveDaemonEndpoint } from "../src/daemon/endpoint.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { check } from "../src/gateway/chain.ts";
import { argHash, recordAlwaysAllowGrant } from "../src/gateway/grants.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { editFileTool } from "../src/tools/edit_file.ts";
import { listDirTool } from "../src/tools/list_dir.ts";
import { searchCorpusTool } from "../src/tools/search_corpus.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { createRegistry } from "../src/tools/registry.ts";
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

function scratch(prefix: string): string {
  const base = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(base);
  mkdirSync(join(base, "proj"), { recursive: true });
  mkdirSync(join(base, "state"), { recursive: true });
  return base;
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

function approvalAnswers(db: ReturnType<typeof openLog>): Array<{ askId: string; provenance: Record<string, unknown> }> {
  const out: Array<{ askId: string; provenance: Record<string, unknown> }> = [];
  const runIds = db.query("select distinct run_id as runId from events").all() as Array<{ runId: string }>;
  for (const { runId } of runIds) {
    for (const e of readRun(db, runId)) {
      if (e.kind !== "approval.answered") continue;
      const payload = JSON.parse(e.payload) as { askId: string; provenance: Record<string, unknown> };
      out.push({ askId: payload.askId, provenance: payload.provenance });
    }
  }
  return out;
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

describe("m3a proofs: channel denies cover every file tool", () => {
  test("key dir refused for all five file tools and run_cmd operands in build, auto, and allow-all", () => {
    const base = scratch("lma-m3a-chdeny-");
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    const keyDir = join(base, "keys");
    mkdirSync(keyDir, { recursive: true });
    const keyFile = join(keyDir, "agent.key");
    writeFileSync(keyFile, "private");
    const db = openLog(":memory:");
    startRun(db, "r");
    const registry = createRegistry([runCmdTool, readFileTool, writeFileTool, editFileTool, listDirTool, searchCorpusTool]);
    try {
      const saved = process.env.KOICHI_KEY_DIR;
      process.env.KOICHI_KEY_DIR = keyDir;
      try {
        const build = { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry, outsideRootPolicy: { allowedRoots: [keyDir] } };
        const auto = { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry, autoTier: true as const };
        for (const opts of [build, auto]) {
          expect(check("read_file", { path: keyFile }, opts).verdict).toBe("deny");
          expect(check("write_file", { path: keyFile, content: "x" }, opts).verdict).toBe("deny");
          expect(check("edit_file", { path: keyFile, old_string: "a", new_string: "b" }, opts).verdict).toBe("deny");
          expect(check("list_dir", { path: keyDir }, opts).verdict).toBe("deny");
          expect(check("search_corpus", { pattern: "private", path: keyDir }, opts).verdict).toBe("deny");
          expect(check("run_cmd", { command: `mycat ${keyFile}` }, opts).verdict).toBe("deny");
        }
        recordAlwaysAllowGrant(db, "r", registry.version);
        const allowed = { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry, outsideRootPolicy: { allowedRoots: [keyDir] } };
        expect(check("read_file", { path: keyFile }, allowed).verdict).toBe("deny");
        expect(check("write_file", { path: keyFile, content: "x" }, allowed).verdict).toBe("deny");
        expect(check("edit_file", { path: keyFile, old_string: "a", new_string: "b" }, allowed).verdict).toBe("deny");
        expect(check("list_dir", { path: keyDir }, allowed).verdict).toBe("deny");
        expect(check("search_corpus", { pattern: "private", path: keyDir }, allowed).verdict).toBe("deny");
        expect(check("run_cmd", { command: `mycat ${keyFile}` }, allowed).verdict).toBe("deny");
      } finally {
        if (saved === undefined) delete process.env.KOICHI_KEY_DIR;
        else process.env.KOICHI_KEY_DIR = saved;
      }
    } finally {
      db.close();
    }
  });
});

describe("m3a proofs: agent answers never log human:true", () => {
  test("agent askUser.respond logs agent provenance", async () => {
    const base = scratch("lma-m3a-askuser-");
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    const provider = scripted((turn) =>
      turn === 0
        ? { proposals: [{ tool: "ask_user", args: { question: "Which option?", options: ["A", "B"] } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
        : { finalAnswer: "picked!", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const agentKp = generateKeyPair();
    const db = openLog(":memory:");
    const { store } = ClientStore.load(stateDir, db);
    const agentRec = store.pair(db, { name: "proof-agent", kind: "agent", scopes: ["read", "operate", "approve"], publicKey: agentKp.publicKey });
    const daemon = await startDaemon({ catalog: defaultCatalog(),
      stateDir,
      db,
      providerFactory: () => provider,
      pollMs: 25,
      requireAuth: true,
      keyBackend: fileKeyBackend(join(stateDir, "keys")),
    });
    const rpc = await authedClient(stateDir, daemon.endpoint, "proof-agent", "agent", agentRec.clientId, agentKp.privateKey);
    try {
      const sessionId = await createSession(rpc, 10, root, "build");
      rpc.call("sessions.subscribe", { sessionId }, 11);
      await rpc.reply();
      rpc.call("prompt", { sessionId, text: "decide" }, 12);
      const turnId = ((await rpc.reply())["result"] as { turnId: string }).turnId;
      const ask = await nextAsk(rpc, turnId);
      rpc.call("askUser.respond", { sessionId, askId: ask.askId, answer: "B" }, 13);
      expect(await rpc.reply()).toMatchObject({ result: { accepted: true } });
      const answers = approvalAnswers(db);
      expect(answers).toHaveLength(1);
      expect(answers[0].provenance).toMatchObject({ kind: "agent", human: false });
    } finally {
      rpc.close();
      await daemon.close();
      db.close();
    }
  });

  test("agent deny of a files.write-raised human-only ask is accepted and logs human:false", async () => {
    const base = scratch("lma-m3a-fwask-");
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(join(root, ".vscode"), { recursive: true });
    writeFileSync(join(root, ".vscode", "settings.json"), JSON.stringify({ note: "seed" }));
    const agentKp = generateKeyPair();
    const db = openLog(":memory:");
    const { store } = ClientStore.load(stateDir, db);
    const agentRec = store.pair(db, { name: "proof-agent", kind: "agent", scopes: ["read", "operate", "approve"], publicKey: agentKp.publicKey });
    const daemon = await startDaemon({ catalog: defaultCatalog(),
      stateDir,
      db,
      providerFactory: () => scripted([]),
      pollMs: 25,
      requireAuth: true,
      keyBackend: fileKeyBackend(join(stateDir, "keys")),
    });
    const rpc = await authedClient(stateDir, daemon.endpoint, "proof-agent", "agent", agentRec.clientId, agentKp.privateKey);
    try {
      const sessionId = await createSession(rpc, 10, root, "build");
      rpc.call("sessions.subscribe", { sessionId }, 11);
      await rpc.reply();
      rpc.call("files.write", { sessionId, path: ".github/workflows/ci.yml", content: "jobs: {}\n" }, 12);
      const writeErr = await rpc.reply();
      const askId = (writeErr["error"] as { data?: { askId?: string } } | undefined)?.data?.askId;
      expect(typeof askId).toBe("string");
      const expectedHash = argHash("write_file", { path: ".github/workflows/ci.yml", content: "jobs: {}\n" });
      expect(expectedHash.length).toBeGreaterThan(0);
      rpc.call("approvals.respond", { sessionId, askId, argHash: expectedHash, decision: "deny", reason: "agent refuses self-config" }, 14);
      expect(await rpc.reply()).toMatchObject({ result: { accepted: true } });
      const answers = approvalAnswers(db);
      expect(answers).toHaveLength(1);
      expect(answers[0].provenance).toMatchObject({ kind: "agent", human: false });
    } finally {
      rpc.close();
      await daemon.close();
      db.close();
    }
  });
});

describe("m3a proofs: answers are single-use and the accepted answer is logged", () => {
  test("duplicate, stale id, and wrong hash are rejected; one approval.answered is logged", async () => {
    const base = scratch("lma-m3a-single-");
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(join(root, ".vscode"), { recursive: true });
    writeFileSync(join(root, ".vscode", "settings.json"), JSON.stringify({ note: "seed" }));
    const provider = scripted((turn) =>
      turn === 0
        ? { proposals: [{ tool: "read_file", args: { path: ".vscode/settings.json" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
        : turn === 1
          ? { proposals: [{ tool: "write_file", args: { path: ".vscode/settings.json", content: "{}" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
          : { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: () => provider, pollMs: 25 });
    const client = attach(await dial(daemon.endpoint));
    await initialize(client);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "update config" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      const ask = await nextAsk(client, turnId);
      client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "once" }, 5);
      expect(await client.reply()).toMatchObject({ result: { accepted: true } });
      client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "once" }, 6);
      expect(await client.reply()).toMatchObject({ result: { accepted: false, outcome: "already_answered" } });
      client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: "0".repeat(64), decision: "once" }, 7);
      expect(await client.reply()).toMatchObject({ result: { accepted: false } });
      client.call("approvals.respond", { sessionId, askId: "ask_missing", argHash: ask.argHash, decision: "once" }, 8);
      expect(await client.reply()).toMatchObject({ result: { accepted: false, outcome: "stale" } });
      expect(approvalAnswers(db)).toHaveLength(1);
    } finally {
      client.close();
      await daemon.close();
      db.close();
    }
  });
});

describe("m3a proofs: the daemon never listens on TCP", () => {
  test("the endpoint is a pipe/socket path and the live daemon answers on it", async () => {
    const base = scratch("lma-m3a-tcp-");
    const stateDir = join(base, "state");
    const endpoint = resolveDaemonEndpoint(stateDir);
    expect(endpoint).not.toMatch(/:\d+$/);
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: () => scripted([]) });
    try {
      expect(daemon.endpoint).not.toMatch(/:\d+$/);
      const socket = await dial(daemon.endpoint);
      socket.destroy();
    } finally {
      await daemon.close();
      db.close();
    }
  });
});

describe("m3a proofs: no private key material in export or the event log", () => {
  test("sessions.export text and every event payload avoid the client private key", async () => {
    const base = scratch("lma-m3a-keyleak-");
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    writeFileSync(join(root, "notes.txt"), "chunk sizing");
    const provider = scripted(() => ({ finalAnswer: "chunked answer", stopReason: "completed", tokensIn: 1, tokensOut: 1 }));
    const agentKp = generateKeyPair();
    const db = openLog(":memory:");
    const { store } = ClientStore.load(stateDir, db);
    const agentRec = store.pair(db, { name: "proof-agent", kind: "agent", scopes: ["read", "operate", "approve"], publicKey: agentKp.publicKey });
    const daemon = await startDaemon({ catalog: defaultCatalog(),
      stateDir,
      db,
      providerFactory: () => provider,
      pollMs: 25,
      requireAuth: true,
      keyBackend: fileKeyBackend(join(stateDir, "keys")),
    });
    const rpc = await authedClient(stateDir, daemon.endpoint, "proof-agent", "agent", agentRec.clientId, agentKp.privateKey);
    try {
      const sessionId = await createSession(rpc, 10, root, "build");
      rpc.call("sessions.subscribe", { sessionId }, 11);
      await rpc.reply();
      rpc.call("prompt", { sessionId, text: "say hi" }, 12);
      await rpc.reply();
      rpc.call("sessions.export", { sessionId, format: "markdown" }, 13);
      const first = await rpc.reply();
      expect(first["result"]).toMatchObject({ sessionId });
      let text = "";
      for (;;) {
        const n = await rpc.notif();
        if (n.method === "export.chunk") {
          text += n.params["chunk"] as string;
          continue;
        }
        if (n.method === "export.done") break;
      }
      expect(text).toContain("chunked answer");
      expect(text).not.toContain(agentKp.privateKey);
      const rows = db.query("select payload as p from events").all() as Array<{ p: string }>;
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(row.p).not.toContain(agentKp.privateKey);
    } finally {
      rpc.close();
      await daemon.close();
      db.close();
    }
  });
});
