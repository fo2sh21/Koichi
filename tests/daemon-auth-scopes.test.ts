import { defaultCatalog } from "../src/tools/catalog.ts";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { parseCredential, type Credential } from "../src/daemon/auth/credential.ts";
import { clientProofPayload, fingerprint, generateKeyPair, hostProofPayload, newNonce, sign, verify } from "../src/daemon/auth/handshake.ts";
import { fileKeyBackend } from "../src/daemon/auth/key-store.ts";
import { ClientStore } from "../src/daemon/auth/client-store.ts";
import { createConnection, type AuthedClient, type Channel } from "../src/daemon/connection.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";
import type { Scope } from "../src/protocol/common.ts";

interface Rpc {
  call(method: string, params: unknown, id: number): void;
  reply(): Promise<Record<string, unknown>>;
  closed(): Promise<void>;
  close(): void;
}

function attach(socket: Socket): Rpc {
  const decoder = createLineDecoder();
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<(msg: Record<string, unknown>) => void> = [];
  const closeWaiters: Array<() => void> = [];
  socket.on("data", (chunk: Buffer) => {
    for (const decoded of decoder.push(chunk)) {
      if (!decoded.ok) continue;
      const msg = decoded.message as Record<string, unknown>;
      const waiter = waiters.shift();
      if (waiter) waiter(msg);
      else queue.push(msg);
    }
  });
  socket.on("close", () => {
    for (const w of closeWaiters.splice(0)) w();
  });
  return {
    call(method, params, id): void {
      socket.write(encodeMessage({ jsonrpc: "2.0", id, method, params }));
    },
    reply(): Promise<Record<string, unknown>> {
      const msg = queue.shift();
      if (msg) return Promise.resolve(msg);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for daemon reply")), 5000);
        waiters.push((m) => {
          clearTimeout(timer);
          resolve(m);
        });
      });
    },
    closed(): Promise<void> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for close")), 5000);
        closeWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
    close(): void {
      socket.destroy();
    },
  };
}

function dial(endpoint: string): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = connect(endpoint);
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

interface Harness {
  dir: string;
  db: ReturnType<typeof openLog>;
  daemon: Daemon;
  cred: Credential;
  hostPub: string;
}

async function startWithAgent(agentScopes: Scope[]): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "daemon-auth-scopes-"));
  const db = openLog(":memory:");
  const kp = generateKeyPair();
  const { store } = ClientStore.load(dir, db);
  const rec = store.pair(db, { name: "reader", kind: "agent", scopes: agentScopes, publicKey: kp.publicKey });
  const daemon = await startDaemon({ catalog: defaultCatalog(),
    stateDir: dir,
    db,
    requireAuth: true,
    keyBackend: fileKeyBackend(join(dir, "keys")),
    unauthTimeoutMs: 5000,
  });
  const daemonId = readFileSync(join(dir, "daemon-id"), "utf8").trim();
  const hostPub = readFileSync(join(dir, "host.pub"), "utf8").trim();
  const cred: Credential = { daemonId, clientId: rec.clientId, privateKey: kp.privateKey, hostFingerprint: fingerprint(hostPub) };
  return { dir, db, daemon, cred, hostPub };
}

async function agentHandshake(rpc: Rpc, cred: Credential, hostPub: string): Promise<void> {
  const nonce = newNonce();
  rpc.call(
    "initialize",
    { protocolVersion: { min: 1, max: 1 }, client: { name: "reader", version: "0", kind: "agent" }, capabilities: [], nonce },
    1,
  );
  const hello = await rpc.reply();
  const result = hello["result"] as { challenge: string; host: { signature: string } };
  expect(verify(hostPub, hostProofPayload({ challenge: result.challenge, clientNonce: nonce }), result.host.signature)).toBe(true);
  rpc.call(
    "authenticate",
    {
      clientId: cred.clientId,
      signature: sign(cred.privateKey, clientProofPayload({ challenge: result.challenge, clientNonce: nonce, hostFingerprint: cred.hostFingerprint, clientId: cred.clientId })),
    },
    2,
  );
  const authed = await rpc.reply();
  expect((authed["result"] as { clientId: string }).clientId).toBe(cred.clientId);
}

function makePair(): { a: Channel; b: Channel } {
  let aData: ((chunk: Buffer) => void) | null = null;
  let bData: ((chunk: Buffer) => void) | null = null;
  let aClosed = false;
  let bClosed = false;
  const a: Channel = {
    kind: "socket",
    send(line: string): void {
      if (bClosed) return;
      bData?.(Buffer.from(line));
    },
    bufferedBytes: () => 0,
    onData: (cb) => {
      aData = cb;
    },
    onClose: () => {},
    close(): void {
      if (aClosed) return;
      aClosed = true;
    },
  };
  const b: Channel = {
    kind: "socket",
    send(line: string): void {
      if (aClosed) return;
      aData?.(Buffer.from(line));
    },
    bufferedBytes: () => 0,
    onData: (cb) => {
      bData = cb;
    },
    onClose: () => {},
    close(): void {
      if (bClosed) return;
      bClosed = true;
    },
  };
  return { a, b };
}

interface DirectClient {
  send(obj: unknown): void;
  next(): Promise<Record<string, unknown>>;
}

function makeDirectClient(ch: Channel): DirectClient {
  const decoder = createLineDecoder();
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<(msg: Record<string, unknown>) => void> = [];
  ch.onData((chunk) => {
    for (const decoded of decoder.push(chunk)) {
      if (!decoded.ok) continue;
      const msg = decoded.message as Record<string, unknown>;
      const waiter = waiters.shift();
      if (waiter) waiter(msg);
      else queue.push(msg);
    }
  });
  return {
    send(obj: unknown): void {
      ch.send(encodeMessage(obj));
    },
    next(): Promise<Record<string, unknown>> {
      const msg = queue.shift();
      if (msg) return Promise.resolve(msg);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for reply")), 5000);
        waiters.push((m) => {
          clearTimeout(timer);
          resolve(m);
        });
      });
    },
  };
}

describe("daemon auth scopes", () => {
  test("a read-only agent is scoped out of operate, approve and admin", async () => {
    const h = await startWithAgent(["read"]);
    try {
      const rpc = attach(await dial(h.daemon.endpoint));
      await agentHandshake(rpc, h.cred, h.hostPub);
      rpc.call("sessions.list", {}, 3);
      expect((await rpc.reply())["result"]).toBeDefined();
      const denied: Array<[string, string]> = [
        ["sessions.create", "operate"],
        ["approvals.respond", "approve"],
        ["clients.list", "admin"],
      ];
      let id = 4;
      for (const [method, scope] of denied) {
        rpc.call(method, {}, id++);
        const reply = await rpc.reply();
        expect((reply["error"] as { code: number }).code).toBe(-32002);
        expect((reply["error"] as { message: string }).message).toContain(`"${scope}"`);
      }
      rpc.close();
    } finally {
      await h.daemon.close();
      h.db.close();
      rmSync(h.dir, { recursive: true, force: true });
    }
  });

  test("unregistered methods are missing, not forbidden", async () => {
    const h = await startWithAgent(["read", "operate", "approve", "admin"]);
    try {
      const rpc = attach(await dial(h.daemon.endpoint));
      await agentHandshake(rpc, h.cred, h.hostPub);
      rpc.call("nope.unknown", {}, 3);
      const reply = await rpc.reply();
      expect((reply["error"] as { code: number }).code).toBe(-32601);
      rpc.close();
    } finally {
      await h.daemon.close();
      h.db.close();
      rmSync(h.dir, { recursive: true, force: true });
    }
  });

  test("kind and scopes come from the store, not the initialize claim", async () => {
    const kp = generateKeyPair();
    const host = generateKeyPair();
    const seen: Array<AuthedClient | null> = [];
    const { a, b } = makePair();
    const conn = createConnection(b, {
      daemonVersion: "test-0",
      capabilities: [],
      auth: {
        host: { daemonId: "d", publicKey: host.publicKey, privateKey: host.privateKey, fingerprint: fingerprint(host.publicKey) },
        lookup: (id: string) =>
          id === "agent-1"
            ? { clientId: "agent-1", name: "reader", kind: "agent", scopes: ["read"], projects: [], publicKey: kp.publicKey }
            : null,
      },
      onRequest: (_method, _params, ctx) => {
        seen.push(ctx.client);
        return { ok: true };
      },
    });
    const client = makeDirectClient(a);
    const nonce = newNonce();
    client.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: { min: 1, max: 1 }, client: { name: "x", version: "0", kind: "human" }, capabilities: [], nonce },
    });
    const hello = await client.next();
    const challenge = (hello["result"] as { challenge: string }).challenge;
    client.send({
      jsonrpc: "2.0",
      id: 2,
      method: "authenticate",
      params: {
        clientId: "agent-1",
        signature: sign(kp.privateKey, clientProofPayload({ challenge, clientNonce: nonce, hostFingerprint: fingerprint(host.publicKey), clientId: "agent-1" })),
      },
    });
    const authed = await client.next();
    expect(authed["result"]).toEqual({ clientId: "agent-1", scopes: ["read"], projects: [] });
    client.send({ jsonrpc: "2.0", id: 3, method: "sessions.list", params: {} });
    const listed = await client.next();
    expect(listed["result"]).toEqual({ ok: true });
    expect(seen[0]?.kind).toBe("agent");
    expect(conn.client?.kind).toBe("agent");
    conn.close();
  });

  test("hand-written store records are rejected, logged, and refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "daemon-auth-rejected-"));
    const db = openLog(":memory:");
    writeFileSync(
      join(dir, "clients.json"),
      JSON.stringify([{ clientId: "ghost", name: "ghost", kind: "agent", scopes: ["admin"], projects: [], publicKey: generateKeyPair().publicKey, createdAt: new Date().toISOString() }]),
    );
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir: dir, db, requireAuth: true, keyBackend: fileKeyBackend(join(dir, "keys")), unauthTimeoutMs: 5000 });
    try {
      const hostPub = readFileSync(join(dir, "host.pub"), "utf8").trim();
      const rejected = readRun(db, "daemon-clients").filter((e) => e.kind === "client.rejected");
      expect(rejected.length).toBe(1);
      expect(rejected[0].actor).toBe("kernel");
      expect(JSON.parse(rejected[0].payload)).toEqual({ clientId: "ghost", name: "ghost" });
      const rpc = attach(await dial(daemon.endpoint));
      const nonce = newNonce();
      rpc.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name: "ghost", version: "0", kind: "agent" }, capabilities: [], nonce }, 1);
      const hello = await rpc.reply();
      const challenge = (hello["result"] as { challenge: string }).challenge;
      const ghost = generateKeyPair();
      rpc.call("authenticate", { clientId: "ghost", signature: sign(ghost.privateKey, clientProofPayload({ challenge, clientNonce: nonce, hostFingerprint: fingerprint(hostPub), clientId: "ghost" })) }, 2);
      const reply = await rpc.reply();
      expect((reply["error"] as { code: number }).code).toBe(-32001);
      await rpc.closed();
    } finally {
      await daemon.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("closeClient drops that client's connection at once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "daemon-auth-close-"));
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir: dir, db, requireAuth: true, keyBackend: fileKeyBackend(join(dir, "keys")), unauthTimeoutMs: 5000 });
    try {
      const daemonId = readFileSync(join(dir, "daemon-id"), "utf8").trim();
      const backend = fileKeyBackend(join(dir, "keys"));
      const cred = parseCredential((await backend.get(`client-${daemonId}`)) as string);
      const rpc = attach(await dial(daemon.endpoint));
      const nonce = newNonce();
      rpc.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name: "t", version: "0", kind: "human" }, capabilities: [], nonce }, 1);
      const hello = await rpc.reply();
      const challenge = (hello["result"] as { challenge: string }).challenge;
      rpc.call("authenticate", { clientId: cred.clientId, signature: sign(cred.privateKey, clientProofPayload({ challenge, clientNonce: nonce, hostFingerprint: cred.hostFingerprint, clientId: cred.clientId })) }, 2);
      await rpc.reply();
      daemon.closeClient(cred.clientId);
      await rpc.closed();
    } finally {
      await daemon.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
