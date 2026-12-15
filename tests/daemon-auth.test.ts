import { defaultCatalog } from "../src/tools/catalog.ts";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { parseCredential, type Credential } from "../src/daemon/auth/credential.ts";
import { clientProofPayload, fingerprint, hostProofPayload, newNonce, sign, verify } from "../src/daemon/auth/handshake.ts";
import { fileKeyBackend } from "../src/daemon/auth/key-store.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";

interface Rpc {
  socket: Socket;
  call(method: string, params: unknown, id: number): void;
  reply(): Promise<Record<string, unknown>>;
  replySoon(ms: number): Promise<Record<string, unknown> | null>;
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
    socket,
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
    replySoon(ms): Promise<Record<string, unknown> | null> {
      const msg = queue.shift();
      if (msg) return Promise.resolve(msg);
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), ms);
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
}

async function startAuthDaemon(unauthTimeoutMs = 5000): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "daemon-auth-"));
  const db = openLog(":memory:");
  const daemon = await startDaemon({ catalog: defaultCatalog(),
    stateDir: dir,
    db,
    requireAuth: true,
    keyBackend: fileKeyBackend(join(dir, "keys")),
    unauthTimeoutMs,
  });
  return { dir, db, daemon };
}

async function localCredential(dir: string): Promise<{ cred: Credential; hostPub: string }> {
  const daemonId = readFileSync(join(dir, "daemon-id"), "utf8").trim();
  const backend = fileKeyBackend(join(dir, "keys"));
  const raw = await backend.get(`client-${daemonId}`);
  if (!raw) throw new Error("local credential missing");
  return { cred: parseCredential(raw), hostPub: readFileSync(join(dir, "host.pub"), "utf8").trim() };
}

async function initializeWith(rpc: Rpc, nonce: string | null, id = 1): Promise<Record<string, unknown>> {
  rpc.call(
    "initialize",
    {
      protocolVersion: { min: 1, max: 1 },
      client: { name: "test", version: "0", kind: "human" },
      capabilities: [],
      ...(nonce === null ? {} : { nonce }),
    },
    id,
  );
  return rpc.reply();
}

async function fullHandshake(
  rpc: Rpc,
  cred: Credential,
  hostPub: string,
): Promise<{ challenge: string; nonce: string; signature: string }> {
  const nonce = newNonce();
  const hello = await initializeWith(rpc, nonce);
  const result = hello["result"] as { challenge: string; host: { daemonId: string; publicKey: string; signature: string } };
  expect(result.host.daemonId).toBe(cred.daemonId);
  expect(result.host.publicKey).toBe(hostPub);
  expect(fingerprint(result.host.publicKey)).toBe(cred.hostFingerprint);
  expect(verify(result.host.publicKey, hostProofPayload({ challenge: result.challenge, clientNonce: nonce }), result.host.signature)).toBe(true);
  const signature = sign(
    cred.privateKey,
    clientProofPayload({ challenge: result.challenge, clientNonce: nonce, hostFingerprint: cred.hostFingerprint, clientId: cred.clientId }),
  );
  rpc.call("authenticate", { clientId: cred.clientId, signature }, 2);
  const authed = await rpc.reply();
  expect(authed["result"]).toEqual({ clientId: cred.clientId, scopes: ["read", "operate", "approve", "admin"], projects: [] });
  return { challenge: result.challenge, nonce, signature };
}

describe("daemon auth handshake", () => {
  test("local credential completes the handshake and can list sessions", async () => {
    const h = await startAuthDaemon();
    try {
      const { cred, hostPub } = await localCredential(h.dir);
      const rpc = attach(await dial(h.daemon.endpoint));
      await fullHandshake(rpc, cred, hostPub);
      rpc.call("sessions.list", {}, 3);
      const listed = await rpc.reply();
      expect(Array.isArray((listed["result"] as { sessions: unknown[] }).sessions)).toBe(true);
      rpc.close();
    } finally {
      await h.daemon.close();
      h.db.close();
      rmSync(h.dir, { recursive: true, force: true });
    }
  });

  test("initialize without a nonce is unauthorized and closes", async () => {
    const h = await startAuthDaemon();
    try {
      const rpc = attach(await dial(h.daemon.endpoint));
      const hello = await initializeWith(rpc, null);
      expect((hello["error"] as { code: number }).code).toBe(-32001);
      await rpc.closed();
    } finally {
      await h.daemon.close();
      h.db.close();
      rmSync(h.dir, { recursive: true, force: true });
    }
  });

  test("wrong key and unknown client fail identically and close", async () => {
    const h = await startAuthDaemon();
    const messages: string[] = [];
    try {
      const { cred } = await localCredential(h.dir);
      for (const mutate of ["key" as const, "id" as const]) {
        const rpc = attach(await dial(h.daemon.endpoint));
        const nonce = newNonce();
        const hello = await initializeWith(rpc, nonce);
        const result = hello["result"] as { challenge: string };
        const badId = mutate === "id" ? "no-such-client" : cred.clientId;
        const badSig =
          mutate === "id"
            ? sign(cred.privateKey, clientProofPayload({ challenge: result.challenge, clientNonce: nonce, hostFingerprint: cred.hostFingerprint, clientId: badId }))
            : "AA".repeat(64);
        rpc.call("authenticate", { clientId: badId, signature: badSig }, 2);
        const reply = await rpc.reply();
        expect((reply["error"] as { code: number }).code).toBe(-32001);
        messages.push((reply["error"] as { message: string }).message);
        await rpc.closed();
      }
      expect(messages[0]).toBe(messages[1]);
    } finally {
      await h.daemon.close();
      h.db.close();
      rmSync(h.dir, { recursive: true, force: true });
    }
  });

  test("a signature replayed on another connection fails and closes", async () => {
    const h = await startAuthDaemon();
    try {
      const { cred, hostPub } = await localCredential(h.dir);
      const first = attach(await dial(h.daemon.endpoint));
      const captured = await fullHandshake(first, cred, hostPub);
      const second = attach(await dial(h.daemon.endpoint));
      const nonce = newNonce();
      const hello = await initializeWith(second, nonce);
      expect((hello["result"] as { challenge: string }).challenge).not.toBe(captured.challenge);
      second.call("authenticate", { clientId: cred.clientId, signature: captured.signature }, 2);
      const reply = await second.reply();
      expect((reply["error"] as { code: number }).code).toBe(-32001);
      await second.closed();
      first.close();
    } finally {
      await h.daemon.close();
      h.db.close();
      rmSync(h.dir, { recursive: true, force: true });
    }
  });

  test("a second authenticate is invalid_state and the connection survives", async () => {
    const h = await startAuthDaemon();
    try {
      const { cred, hostPub } = await localCredential(h.dir);
      const rpc = attach(await dial(h.daemon.endpoint));
      const { nonce, challenge } = await fullHandshake(rpc, cred, hostPub);
      const again = sign(cred.privateKey, clientProofPayload({ challenge, clientNonce: nonce, hostFingerprint: cred.hostFingerprint, clientId: cred.clientId }));
      rpc.call("authenticate", { clientId: cred.clientId, signature: again }, 3);
      const reply = await rpc.reply();
      expect((reply["error"] as { code: number }).code).toBe(-32005);
      rpc.call("sessions.list", {}, 4);
      const listed = await rpc.reply();
      expect(Array.isArray((listed["result"] as { sessions: unknown[] }).sessions)).toBe(true);
      rpc.close();
    } finally {
      await h.daemon.close();
      h.db.close();
      rmSync(h.dir, { recursive: true, force: true });
    }
  });

  test("calls before authenticate are unauthorized and send nothing", async () => {
    const h = await startAuthDaemon();
    try {
      const rpc = attach(await dial(h.daemon.endpoint));
      await initializeWith(rpc, newNonce());
      rpc.call("sessions.list", {}, 2);
      const reply = await rpc.reply();
      expect((reply["error"] as { code: number }).code).toBe(-32001);
      expect(await rpc.replySoon(100)).toBeNull();
      rpc.close();
    } finally {
      await h.daemon.close();
      h.db.close();
      rmSync(h.dir, { recursive: true, force: true });
    }
  });

  test("unauthenticated connections close after the timeout", async () => {
    const h = await startAuthDaemon(200);
    try {
      const rpc = attach(await dial(h.daemon.endpoint));
      await initializeWith(rpc, newNonce());
      await rpc.closed();
    } finally {
      await h.daemon.close();
      h.db.close();
      rmSync(h.dir, { recursive: true, force: true });
    }
  });

  test("auth off keeps the old behavior", async () => {
    const dir = mkdtempSync(join(tmpdir(), "daemon-auth-off-"));
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir: dir, db, requireAuth: false });
    try {
      const rpc = attach(await dial(daemon.endpoint));
      const hello = await initializeWith(rpc, null);
      expect((hello["result"] as { protocolVersion: number }).protocolVersion).toBe(1);
      rpc.call("sessions.list", {}, 2);
      const listed = await rpc.reply();
      expect(Array.isArray((listed["result"] as { sessions: unknown[] }).sessions)).toBe(true);
      expect(daemon.clients).toBeNull();
      rpc.close();
    } finally {
      await daemon.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
