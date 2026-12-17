import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientRpcError, connectLocal } from "../src/client/index.ts";
import { openLog } from "../src/core/event-log.ts";
import { ClientStore } from "../src/daemon/auth/client-store.ts";
import { clientProofPayload, fingerprint, generateKeyPair, hostProofPayload, newNonce, sign, verify } from "../src/daemon/auth/handshake.ts";
import { fileKeyBackend } from "../src/daemon/auth/key-store.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";

const INFO = { name: "files-read", version: "0.0.0", kind: "human" as const };
const MARKER = "lmafilesreadmarker9371";

let daemon: Daemon | null = null;
const dirs: string[] = [];
const dbs: Array<ReturnType<typeof openLog>> = [];

afterEach(async () => {
  if (daemon) await daemon.close();
  daemon = null;
  for (const db of dbs.splice(0)) db.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function scratchProject(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "files-read-proj-")));
  dirs.push(root);
  writeFileSync(join(root, "a.txt"), "l0\nl1\nl2\nl3\n");
  writeFileSync(join(root, "note.txt"), `hello ${MARKER}\nsecond line\n`);
  writeFileSync(join(root, ".env"), "X=1\n");
  writeFileSync(join(root, "binary.bin"), Buffer.from([104, 105, 0, 120, 121]));
  mkdirSync(join(root, "sub"), { recursive: true });
  writeFileSync(join(root, "sub", "b.md"), "# b\n");
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, ".git", "hidden.txt"), "nope\n");
  return root;
}

async function boot(): Promise<{ stateDir: string; db: ReturnType<typeof openLog>; admin: Awaited<ReturnType<typeof connectLocal>> }> {
  const stateDir = mkdtempSync(join(tmpdir(), "files-read-state-"));
  dirs.push(stateDir);
  const db = openLog(":memory:");
  dbs.push(db);
  daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, requireAuth: true, keyBackend: fileKeyBackend(join(stateDir, "keys")), unauthTimeoutMs: 5000 });
  const admin = await connectLocal({ stateDir, keyBackend: fileKeyBackend(join(stateDir, "keys")) }, INFO);
  return { stateDir, db, admin };
}

async function makeSession(admin: Awaited<ReturnType<typeof connectLocal>>, projectRoot: string): Promise<string> {
  const created = (await admin.request("sessions.create", { projectRoot, mode: "build" })) as { session: { sessionId: string } };
  return created.session.sessionId;
}

async function fails(admin: Awaited<ReturnType<typeof connectLocal>>, method: string, params: unknown): Promise<{ code: number; message: string }> {
  const err = await admin.request(method, params).then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ClientRpcError);
  return { code: (err as ClientRpcError).code, message: (err as ClientRpcError).message };
}

test("files.list returns sorted entries with kinds and skips .git", async () => {
  const root = scratchProject();
  const { db, admin } = await boot();
  try {
    const sessionId = await makeSession(admin, root);
    const res = (await admin.request("files.list", { sessionId })) as { files: Array<{ path: string; kind: string }> };
    const paths = res.files.map((f) => `${f.kind}:${f.path}`);
    expect(paths).toContain("file:a.txt");
    expect(paths).toContain("dir:sub");
    expect(paths).toContain("file:sub/b.md");
    expect(paths.find((p) => p.includes(".git"))).toBeUndefined();
    expect(paths.find((p) => p.includes(".env"))).toBeUndefined();
    expect(res.files.map((f) => f.path)).toEqual([...res.files.map((f) => f.path)].sort());
  } finally {
    await admin.close();
  }
});

test("files.list honors glob and reports errors by kind", async () => {
  const root = scratchProject();
  const { db, admin } = await boot();
  try {
    const sessionId = await makeSession(admin, root);
    const res = (await admin.request("files.list", { sessionId, glob: "*.md" })) as { files: Array<{ path: string }> };
    expect(res.files.map((f) => f.path)).toEqual(["sub/b.md"]);
    expect((await fails(admin, "files.list", { sessionId, path: 123 })).code).toBe(ERROR_CODES.invalid_params);
    expect((await fails(admin, "files.list", { sessionId, path: "missing-dir" })).code).toBe(ERROR_CODES.not_found);
    expect((await fails(admin, "files.list", { sessionId, path: "../" })).code).toBe(ERROR_CODES.forbidden_scope);
    expect((await fails(admin, "files.list", { sessionId, path: ".env" })).code).toBe(ERROR_CODES.forbidden_scope);
    expect((await fails(admin, "files.list", { sessionId, path: "a.txt" })).code).toBe(ERROR_CODES.invalid_params);
    expect((await fails(admin, "files.list", { sessionId, path: "nope" })).code).toBe(ERROR_CODES.not_found);
  } finally {
    await admin.close();
  }
});

test("files.read returns content, slices ranges, and maps errors", async () => {
  const root = scratchProject();
  const { db, admin } = await boot();
  try {
    const sessionId = await makeSession(admin, root);
    const full = (await admin.request("files.read", { sessionId, path: "a.txt" })) as { content: string; truncated?: boolean };
    expect(full.content).toBe("l0\nl1\nl2\nl3\n");
    expect(full.truncated).toBeUndefined();
    const ranged = (await admin.request("files.read", { sessionId, path: "a.txt", range: { start: 1, end: 3 } })) as { content: string };
    expect(ranged.content).toBe("l1\nl2");
    expect((await fails(admin, "files.read", { sessionId, path: "a.txt", range: { start: 3, end: 1 } })).code).toBe(ERROR_CODES.invalid_params);
    expect((await fails(admin, "files.read", { sessionId, path: "binary.bin" })).code).toBe(ERROR_CODES.invalid_params);
    expect((await fails(admin, "files.read", { sessionId, path: "sub" })).code).toBe(ERROR_CODES.invalid_params);
    expect((await fails(admin, "files.read", { sessionId, path: "missing.txt" })).code).toBe(ERROR_CODES.not_found);
    expect((await fails(admin, "files.read", { sessionId, path: ".env" })).code).toBe(ERROR_CODES.forbidden_scope);
    expect((await fails(admin, "files.read", { sessionId, path: "../x" })).code).toBe(ERROR_CODES.forbidden_scope);
    expect((await fails(admin, "files.read", { sessionId: "nope", path: "a.txt" })).code).toBe(ERROR_CODES.not_found);
  } finally {
    await admin.close();
  }
});

test("files.read truncates past 1 MiB and masks secret values", async () => {
  const root = scratchProject();
  writeFileSync(join(root, "big.txt"), "x".repeat(1048576 + 100));
  const secret = "sk-" + "testkey" + "ABCDEFGH12345678";
  writeFileSync(join(root, "leak.txt"), `token ${secret} end\n`);
  const { db, admin } = await boot();
  try {
    const sessionId = await makeSession(admin, root);
    const big = (await admin.request("files.read", { sessionId, path: "big.txt" })) as { content: string; truncated?: boolean };
    expect(big.truncated).toBe(true);
    expect(big.content.length).toBe(1048576);
    const leak = (await admin.request("files.read", { sessionId, path: "leak.txt" })) as { content: string };
    expect(leak.content).toContain("[REDACTED:VALUE]");
    expect(leak.content).not.toContain(secret);
  } finally {
    await admin.close();
  }
});

test("files.complete suggests paths, honors limit, and stays empty off-project", async () => {
  const root = scratchProject();
  const { db, admin } = await boot();
  try {
    const sessionId = await makeSession(admin, root);
    const sub = (await admin.request("files.complete", { sessionId, prefix: "sub" })) as { completions: string[] };
    expect(sub.completions).toEqual(["sub/"]);
    const a = (await admin.request("files.complete", { sessionId, prefix: "a" })) as { completions: string[] };
    expect(a.completions).toEqual(["a.txt"]);
    const all = (await admin.request("files.complete", { sessionId, prefix: "", limit: 2 })) as { completions: string[] };
    expect(all.completions).toHaveLength(2);
    const missing = (await admin.request("files.complete", { sessionId, prefix: "nope/nada" })) as { completions: string[] };
    expect(missing.completions).toEqual([]);
    const hidden = (await admin.request("files.complete", { sessionId, prefix: ".e" })) as { completions: string[] };
    expect(hidden.completions).toEqual([]);
    expect((await fails(admin, "files.complete", { sessionId, prefix: "../x" })).code).toBe(ERROR_CODES.forbidden_scope);
    expect((await fails(admin, "files.complete", { sessionId, prefix: "x", limit: 0 })).code).toBe(ERROR_CODES.invalid_params);
  } finally {
    await admin.close();
  }
});

test("files calls open no runs and keep file text out of the log", async () => {
  const root = scratchProject();
  const { db, admin } = await boot();
  try {
    const sessionId = await makeSession(admin, root);
    const runsBefore = (db.query("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n;
    const eventsBefore = (db.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
    await admin.request("files.list", { sessionId });
    await admin.request("files.read", { sessionId, path: "note.txt" });
    await admin.request("files.complete", { sessionId, prefix: "n" });
    expect((db.query("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n).toBe(runsBefore);
    expect((db.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(eventsBefore);
    expect((db.query("SELECT COUNT(*) AS n FROM events WHERE payload LIKE '%" + MARKER + "%'").get() as { n: number }).n).toBe(0);
  } finally {
    await admin.close();
  }
});

interface RawRpc {
  call(method: string, params: unknown, id: number): void;
  reply(): Promise<Record<string, unknown>>;
  close(): void;
}

function attach(socket: Socket): RawRpc {
  const decoder = createLineDecoder();
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<(msg: Record<string, unknown>) => void> = [];
  socket.on("data", (chunk: Buffer) => {
    for (const decoded of decoder.push(chunk)) {
      if (!decoded.ok) continue;
      const msg = decoded.message as Record<string, unknown>;
      const waiter = waiters.shift();
      if (waiter) waiter(msg);
      else queue.push(msg);
    }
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

test("a client scoped to another project gets not_found for the session", async () => {
  const root = scratchProject();
  const otherRoot = realpathSync(mkdtempSync(join(tmpdir(), "files-read-other-")));
  dirs.push(otherRoot);
  writeFileSync(join(otherRoot, "other.txt"), "other\n");
  const stateDir = mkdtempSync(join(tmpdir(), "files-read-state-"));
  dirs.push(stateDir);
  const db = openLog(":memory:");
  dbs.push(db);
  const kp = generateKeyPair();
  const { store } = ClientStore.load(stateDir, db);
  const rec = store.pair(db, { name: "restricted", kind: "agent", scopes: ["read"], projects: [otherRoot], publicKey: kp.publicKey });
  daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, requireAuth: true, keyBackend: fileKeyBackend(join(stateDir, "keys")), unauthTimeoutMs: 5000 });
  const admin = await connectLocal({ stateDir, keyBackend: fileKeyBackend(join(stateDir, "keys")) }, INFO);
  try {
    const sessionId = await makeSession(admin, root);
    const otherSessionId = await makeSession(admin, otherRoot);
    const hostPub = readFileSync(join(stateDir, "host.pub"), "utf8").trim();
    const rpc = attach(await dial(daemon!.endpoint));
    const nonce = newNonce();
    rpc.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name: "restricted", version: "0", kind: "agent" }, capabilities: [], nonce }, 1);
    const hello = await rpc.reply();
    const result = hello["result"] as { challenge: string; host: { signature: string } };
    expect(verify(hostPub, hostProofPayload({ challenge: result.challenge, clientNonce: nonce }), result.host.signature)).toBe(true);
    rpc.call("authenticate", { clientId: rec.clientId, signature: sign(kp.privateKey, clientProofPayload({ challenge: result.challenge, clientNonce: nonce, hostFingerprint: fingerprint(hostPub), clientId: rec.clientId })) }, 2);
    const authed = await rpc.reply();
    expect((authed["result"] as { clientId: string }).clientId).toBe(rec.clientId);
    rpc.call("files.list", { sessionId }, 3);
    const denied = await rpc.reply();
    expect((denied["error"] as { code: number }).code).toBe(ERROR_CODES.not_found);
    rpc.call("files.list", { sessionId: otherSessionId }, 4);
    const allowed = await rpc.reply();
    const allowedFiles = (allowed["result"] as { files: unknown[] }).files ?? [];
    expect(allowedFiles).toHaveLength(1);
    rpc.close();
  } finally {
    await admin.close();
  }
});
