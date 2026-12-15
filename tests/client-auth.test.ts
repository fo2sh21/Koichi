import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { loadLocalCredential } from "../src/client/credentials.ts";
import { ClientRpcError, connectLocal, connectStreams } from "../src/client/index.ts";
import { openLog } from "../src/core/event-log.ts";
import {
  clientProofPayload,
  fingerprint,
  generateKeyPair,
  hostProofPayload,
  sign,
  verify,
} from "../src/daemon/auth/handshake.ts";
import { serializeCredential, type Credential } from "../src/daemon/auth/credential.ts";
import { fileKeyBackend, type KeyBackend } from "../src/daemon/auth/key-store.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { parseExecArgs } from "../src/runtime/exec/args.ts";
import { EXIT_CODES, runExec, type ExecIO } from "../src/runtime/exec/exec.ts";
import { scripted } from "./scripted-provider.ts";

const tmpRoots: string[] = [];
afterAll(() => {
  for (const dir of tmpRoots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

const INFO = { name: "test", version: "0", kind: "human" } as const;
const NONCE_SHAPE = /^[A-Za-z0-9_-]{16,128}$/;

function makeStateDir(prefix: string): string {
  const base = mkdtempSync(join(tmpdir(), prefix));
  tmpRoots.push(base);
  const stateDir = join(base, "state");
  mkdirSync(stateDir, { recursive: true });
  return stateDir;
}

function flipFirstChar(s: string): string {
  const first = s[0]!;
  return (first === "A" ? "B" : "A") + s.slice(1);
}

function makeCredential(daemonId: string, hostPublicKey: string): { credential: Credential; clientKeys: { publicKey: string; privateKey: string } } {
  const clientKeys = generateKeyPair();
  const credential: Credential = {
    daemonId,
    clientId: "client-1",
    privateKey: clientKeys.privateKey,
    hostFingerprint: fingerprint(hostPublicKey),
  };
  return { credential, clientKeys };
}

interface FakeOpts {
  readonly daemonId: string;
  readonly host?: { publicKey: string; privateKey: string };
  readonly signWithPrivateKey?: string;
  readonly tamperHostSignature?: boolean;
  readonly clientPublicKey?: string;
  readonly authenticateError?: { code: number; message: string };
  readonly dropProjects?: boolean;
}

interface FakeSeen {
  methods: string[];
  nonce: string | null;
  answeredInitialize: boolean;
  authenticateParams: Record<string, unknown> | null;
  clientSignatureValid: boolean | null;
}

function startFakeDaemon(opts: FakeOpts): { toClient: PassThrough; toServer: PassThrough; seen: FakeSeen } {
  const toClient = new PassThrough();
  const toServer = new PassThrough();
  const seen: FakeSeen = {
    methods: [],
    nonce: null,
    answeredInitialize: false,
    authenticateParams: null,
    clientSignatureValid: null,
  };
  let buf = "";
  let challenge = "";
  let clientNonce = "";
  let hostFingerprint = "";

  function reply(id: unknown, payload: Record<string, unknown>): void {
    toClient.write(JSON.stringify({ jsonrpc: "2.0", id, ...payload }) + "\n");
  }

  function onInitialize(msg: { id?: unknown; params?: unknown }): void {
    seen.methods.push("initialize");
    const params = msg.params as { nonce?: unknown } | undefined;
    seen.nonce = typeof params?.nonce === "string" ? params.nonce : null;
    challenge = `fake-challenge-${seen.methods.length}`;
    clientNonce = seen.nonce ?? "";
    const host = opts.host;
    const result: Record<string, unknown> = {
      protocolVersion: 1,
      daemon: { version: "fake" },
      capabilities: [],
      challenge,
    };
    if (host !== undefined) {
      hostFingerprint = fingerprint(host.publicKey);
      let signature = sign(opts.signWithPrivateKey ?? host.privateKey, hostProofPayload({ challenge, clientNonce }));
      if (opts.tamperHostSignature === true) signature = flipFirstChar(signature);
      result["host"] = { daemonId: opts.daemonId, publicKey: host.publicKey, signature };
    }
    seen.answeredInitialize = true;
    reply(msg.id, { result });
  }

  function onAuthenticate(msg: { id?: unknown; params?: unknown }): void {
    seen.methods.push("authenticate");
    seen.authenticateParams = msg.params as Record<string, unknown>;
    if (opts.authenticateError !== undefined) {
      reply(msg.id, { error: { code: opts.authenticateError.code, message: opts.authenticateError.message } });
      return;
    }
    const params = seen.authenticateParams as { clientId?: unknown; signature?: unknown };
    if (opts.clientPublicKey !== undefined) {
      seen.clientSignatureValid =
        typeof params.clientId === "string" &&
        typeof params.signature === "string" &&
        verify(
          opts.clientPublicKey,
          clientProofPayload({ challenge, clientNonce, hostFingerprint, clientId: params.clientId }),
          params.signature,
        );
    }
    if (opts.dropProjects === true) {
      reply(msg.id, { result: { clientId: params.clientId, scopes: ["read"] } });
      return;
    }
    reply(msg.id, { result: { clientId: params.clientId, scopes: ["read"], projects: ["proj-a"] } });
  }

  toServer.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let idx = buf.indexOf("\n");
    while (idx >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.length > 0) {
        const msg = JSON.parse(line) as { id?: unknown; method?: unknown; params?: unknown };
        if (msg.method === "initialize") onInitialize(msg);
        else if (msg.method === "authenticate") onAuthenticate(msg);
      }
      idx = buf.indexOf("\n");
    }
  });
  return { toClient, toServer, seen };
}

function capture(): { out: string[]; err: string[]; io: ExecIO } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) } };
}

describe("client auth handshake", () => {
  test("initialize always carries a fresh nonce; no credential means no authenticate", async () => {
    const host = generateKeyPair();
    const first = startFakeDaemon({ daemonId: "d", host });
    const client = await connectStreams(first.toClient, first.toServer, { ...INFO });
    try {
      expect(client.auth).toBeNull();
      expect(first.seen.nonce).toMatch(NONCE_SHAPE);
      expect(first.seen.methods).toEqual(["initialize"]);
    } finally {
      await client.close();
    }
    const second = startFakeDaemon({ daemonId: "d", host });
    const other = await connectStreams(second.toClient, second.toServer, { ...INFO });
    try {
      expect(second.seen.nonce).toMatch(NONCE_SHAPE);
      expect(second.seen.nonce).not.toBe(first.seen.nonce);
    } finally {
      await other.close();
    }
  });

  test("valid credential completes the handshake and exposes auth", async () => {
    const host = generateKeyPair();
    const { credential, clientKeys } = makeCredential("daemon-1", host.publicKey);
    const fake = startFakeDaemon({ daemonId: "daemon-1", host, clientPublicKey: clientKeys.publicKey });
    const client = await connectStreams(fake.toClient, fake.toServer, { ...INFO }, { credential });
    try {
      expect(client.auth).toEqual({ clientId: "client-1", scopes: ["read"], projects: ["proj-a"] });
      expect(fake.seen.methods).toEqual(["initialize", "authenticate"]);
      expect(fake.seen.clientSignatureValid).toBe(true);
    } finally {
      await client.close();
    }
  });

  test("credential loader runs only after the initialize reply", async () => {
    const host = generateKeyPair();
    const { credential } = makeCredential("daemon-1", host.publicKey);
    const fake = startFakeDaemon({ daemonId: "daemon-1", host });
    let calls = 0;
    let sawReplyAtCall = false;
    const client = await connectStreams(
      fake.toClient,
      fake.toServer,
      { ...INFO },
      {
        credential: () => {
          calls += 1;
          sawReplyAtCall = fake.seen.answeredInitialize;
          return Promise.resolve(credential);
        },
      },
    );
    try {
      expect(calls).toBe(1);
      expect(sawReplyAtCall).toBe(true);
      expect(client.auth?.clientId).toBe("client-1");
    } finally {
      await client.close();
    }
  });

  test("missing host identity fails closed without authenticate", async () => {
    const host = generateKeyPair();
    const { credential } = makeCredential("daemon-1", host.publicKey);
    const fake = startFakeDaemon({ daemonId: "daemon-1" });
    const err = await connectStreams(fake.toClient, fake.toServer, { ...INFO }, { credential }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ClientRpcError);
    expect((err as ClientRpcError).code).toBe(ERROR_CODES.unauthorized);
    expect(fake.seen.methods).toEqual(["initialize"]);
  });

  test("daemon id mismatch fails closed without authenticate", async () => {
    const host = generateKeyPair();
    const { credential } = makeCredential("daemon-1", host.publicKey);
    const fake = startFakeDaemon({ daemonId: "other-daemon", host });
    const err = await connectStreams(fake.toClient, fake.toServer, { ...INFO }, { credential }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ClientRpcError);
    expect((err as ClientRpcError).code).toBe(ERROR_CODES.unauthorized);
    expect(fake.seen.methods).toEqual(["initialize"]);
  });

  test("squatter key with a valid signature fails closed without authenticate", async () => {
    const host = generateKeyPair();
    const squatter = generateKeyPair();
    const { credential } = makeCredential("daemon-1", host.publicKey);
    const fake = startFakeDaemon({ daemonId: "daemon-1", host: squatter });
    const err = await connectStreams(fake.toClient, fake.toServer, { ...INFO }, { credential }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ClientRpcError);
    expect((err as ClientRpcError).code).toBe(ERROR_CODES.unauthorized);
    expect(fake.seen.methods).toEqual(["initialize"]);
  });

  test("tampered host signature fails closed without authenticate", async () => {
    const host = generateKeyPair();
    const { credential } = makeCredential("daemon-1", host.publicKey);
    const fake = startFakeDaemon({ daemonId: "daemon-1", host, tamperHostSignature: true });
    const err = await connectStreams(fake.toClient, fake.toServer, { ...INFO }, { credential }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ClientRpcError);
    expect((err as ClientRpcError).code).toBe(ERROR_CODES.unauthorized);
    expect(fake.seen.methods).toEqual(["initialize"]);
  });

  test("daemon authenticate error surfaces as unauthorized", async () => {
    const host = generateKeyPair();
    const { credential } = makeCredential("daemon-1", host.publicKey);
    const fake = startFakeDaemon({
      daemonId: "daemon-1",
      host,
      authenticateError: { code: ERROR_CODES.unauthorized, message: "unknown client" },
    });
    const err = await connectStreams(fake.toClient, fake.toServer, { ...INFO }, { credential }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ClientRpcError);
    expect((err as ClientRpcError).code).toBe(ERROR_CODES.unauthorized);
    expect(fake.seen.methods).toEqual(["initialize", "authenticate"]);
  });

  test("malformed authenticate result fails closed", async () => {
    const host = generateKeyPair();
    const { credential } = makeCredential("daemon-1", host.publicKey);
    const fake = startFakeDaemon({ daemonId: "daemon-1", host, dropProjects: true });
    const err = await connectStreams(fake.toClient, fake.toServer, { ...INFO }, { credential }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ClientRpcError);
    expect((err as ClientRpcError).code).toBe(ERROR_CODES.unauthorized);
  });
});

describe("loadLocalCredential", () => {
  async function seedCredential(stateDir: string, backend: KeyBackend, credential: Credential): Promise<void> {
    writeFileSync(join(stateDir, "daemon-id"), `${credential.daemonId}\n`);
    await backend.set(`client-${credential.daemonId}`, serializeCredential(credential));
  }

  test("round-trips a stored credential", async () => {
    const stateDir = makeStateDir("lma-auth-load-");
    const backend = fileKeyBackend(join(stateDir, "keys"));
    const { credential } = makeCredential("daemon-9", generateKeyPair().publicKey);
    await seedCredential(stateDir, backend, credential);
    await expect(loadLocalCredential(stateDir, backend)).resolves.toEqual(credential);
  });

  test("returns null when daemon-id is missing", async () => {
    const stateDir = makeStateDir("lma-auth-noid-");
    const backend = fileKeyBackend(join(stateDir, "keys"));
    await expect(loadLocalCredential(stateDir, backend)).resolves.toBeNull();
  });

  test("returns null when no credential is stored", async () => {
    const stateDir = makeStateDir("lma-auth-nocred-");
    const backend = fileKeyBackend(join(stateDir, "keys"));
    writeFileSync(join(stateDir, "daemon-id"), "daemon-9\n");
    await expect(loadLocalCredential(stateDir, backend)).resolves.toBeNull();
  });

  test("returns null when the stored credential is corrupt", async () => {
    const stateDir = makeStateDir("lma-auth-badcred-");
    const backend = fileKeyBackend(join(stateDir, "keys"));
    writeFileSync(join(stateDir, "daemon-id"), "daemon-9\n");
    await backend.set("client-daemon-9", "not-json{{{");
    await expect(loadLocalCredential(stateDir, backend)).resolves.toBeNull();
  });

  test("connectLocal fails closed when the daemon offers no host identity", async () => {
    const stateDir = makeStateDir("lma-auth-local-");
    const backend = fileKeyBackend(join(stateDir, "keys"));
    const { credential } = makeCredential("daemon-9", generateKeyPair().publicKey);
    await seedCredential(stateDir, backend, credential);
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir, db, providerFactory: () => scripted([]), pollMs: 10 });
    try {
      const err = await connectLocal({ stateDir, keyBackend: backend }, { ...INFO }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ClientRpcError);
      expect((err as ClientRpcError).code).toBe(ERROR_CODES.unauthorized);
    } finally {
      await daemon.close();
    }
  });
});

describe("exec --credential", () => {
  test("parses the space and equals forms", () => {
    expect(parseExecArgs(["--credential", "a.json", "hi"]).credential).toBe("a.json");
    expect(parseExecArgs(["--credential=b.json", "hi"]).credential).toBe("b.json");
    expect(parseExecArgs(["hi"]).credential).toBeUndefined();
  });

  test("missing credential file exits 3", async () => {
    const stateDir = makeStateDir("lma-auth-exec-missing-");
    const { io, err } = capture();
    const code = await runExec(
      ["--state-dir", stateDir, "--credential", join(stateDir, "nope.json"), "hi"],
      io,
    );
    expect(code).toBe(EXIT_CODES.ERROR);
    expect(err.join("")).toMatch(/cannot load credential/i);
  });

  test("invalid credential file exits 3", async () => {
    const stateDir = makeStateDir("lma-auth-exec-invalid-");
    const badFile = join(stateDir, "bad.json");
    writeFileSync(badFile, "{oops");
    const { io, err } = capture();
    const code = await runExec(["--state-dir", stateDir, "--credential", badFile, "hi"], io);
    expect(code).toBe(EXIT_CODES.ERROR);
    expect(err.join("")).toMatch(/cannot load credential/i);
  });

  test("valid credential with an unreachable daemon exits 3 without leaking key material", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-auth-exec-unreach-"));
    tmpRoots.push(base);
    const root = join(base, "proj");
    mkdirSync(root, { recursive: true });
    const fileStateDir = join(base, "file-state");
    writeFileSync(fileStateDir, "not-a-directory");
    const host = generateKeyPair();
    const { credential } = makeCredential("daemon-9", host.publicKey);
    const credFile = join(base, "cred.json");
    writeFileSync(credFile, serializeCredential(credential));
    const { io, err } = capture();
    const code = await runExec(
      ["--project-root", root, "--state-dir", fileStateDir, "--credential", credFile, "hi"],
      io,
    );
    expect(code).toBe(EXIT_CODES.ERROR);
    const stderr = err.join("");
    expect(stderr).not.toContain(credential.privateKey);
    expect(stderr).not.toContain(credential.hostFingerprint);
  });
});
