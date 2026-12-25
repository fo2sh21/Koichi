import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { CLIENTS_RUN_ID, ClientStore, ensureLocalClient } from "../src/daemon/auth/client-store.ts";
import { parseCredential, readCredentialFile, serializeCredential, writeCredentialFile } from "../src/daemon/auth/credential.ts";
import {
  clientProofPayload,
  fingerprint,
  generateKeyPair,
  hostProofPayload,
  newNonce,
  sign,
  verify,
} from "../src/daemon/auth/handshake.ts";
import { loadOrCreateHostIdentity } from "../src/daemon/auth/identity.ts";
import { fileKeyBackend } from "../src/daemon/auth/key-store.ts";
import { METHOD_SCOPES, requiredScope } from "../src/daemon/auth/scopes.ts";
import { REGISTRY } from "../src/protocol/registry.ts";
import { readClientConsistency } from "../src/runtime/doctor/env/context.ts";

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), "auth-core-"));
}

describe("a public key that looks like a secret", () => {
  test("stays paired after a restart, and a swapped key is still refused", () => {
    const dir = tmpDir();
    const db = openLog(":memory:");
    try {
      const publicKey = ["dDF1LjSVf5pl-s", "k-kcEupwFsbUMXZJVen8veXEqYm0M"].join("");
      const rec = ClientStore.fresh(dir).pair(db, { name: "c1", kind: "agent", scopes: ["read"], publicKey });
      expect(readRun(db, CLIENTS_RUN_ID).find((e) => e.kind === "client.paired")!.payload).toContain("REDACTED");
      expect(ClientStore.load(dir, db).store.get(rec.clientId)?.publicKey).toBe(publicKey);
      expect(readClientConsistency(dir, db).pairedLive).toMatchObject([{ clientId: rec.clientId, publicKey }]);
      writeFileSync(join(dir, "clients.json"), JSON.stringify([{ ...rec, publicKey: generateKeyPair().publicKey }]));
      expect(ClientStore.load(dir, db).store.get(rec.clientId)).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("handshake signatures", () => {
  test("sign and verify round trip", () => {
    const kp = generateKeyPair();
    const payload = hostProofPayload({ challenge: "ch-1", clientNonce: newNonce() });
    expect(verify(kp.publicKey, payload, sign(kp.privateKey, payload))).toBe(true);
    expect(fingerprint(kp.publicKey).startsWith("sha256:")).toBe(true);
  });

  test("verify rejects wrong key, mutated fields, cross payloads and garbage", () => {
    const a = generateKeyPair();
    const b = generateKeyPair();
    const host = { challenge: "ch-1", clientNonce: "n-1" };
    const client = { ...host, hostFingerprint: fingerprint(a.publicKey), clientId: "c-1" };
    const hostPayload = hostProofPayload(host);
    const clientPayload = clientProofPayload(client);
    const hostSig = sign(a.privateKey, hostPayload);
    const clientSig = sign(a.privateKey, clientPayload);
    expect(verify(b.publicKey, hostPayload, hostSig)).toBe(false);
    expect(verify(a.publicKey, hostProofPayload({ challenge: "ch-2", clientNonce: "n-1" }), hostSig)).toBe(false);
    expect(verify(a.publicKey, hostProofPayload({ challenge: "ch-1", clientNonce: "n-2" }), hostSig)).toBe(false);
    for (const mutated of [
      { ...client, challenge: "ch-2" },
      { ...client, clientNonce: "n-2" },
      { ...client, hostFingerprint: fingerprint(b.publicKey) },
      { ...client, clientId: "c-2" },
    ]) {
      expect(verify(a.publicKey, clientProofPayload(mutated), clientSig)).toBe(false);
    }
    expect(verify(a.publicKey, clientPayload, hostSig)).toBe(false);
    expect(verify(a.publicKey, hostPayload, clientSig)).toBe(false);
    for (const bad of ["", "!!!", "AAAA", a.publicKey]) {
      expect(verify(a.publicKey, hostPayload, bad)).toBe(false);
      expect(verify("!!!", hostPayload, hostSig)).toBe(false);
    }
  });
});

describe("file key backend", () => {
  test("round trips values and rejects bad names", async () => {
    const dir = tmpDir();
    const backend = fileKeyBackend(dir);
    expect(await backend.get("host-abc")).toBeNull();
    await backend.set("host-abc", "secret-value");
    expect(await backend.get("host-abc")).toBe("secret-value");
    await backend.delete("host-abc");
    expect(await backend.get("host-abc")).toBeNull();
    for (const name of ["Bad", "a/b", "..", "", "A B"]) {
      await expect(backend.get(name)).rejects.toThrow();
      await expect(backend.set(name, "x")).rejects.toThrow();
    }
  });

  test("dir and files are user-only", async () => {
    if (process.platform === "win32") return;
    const dir = tmpDir();
    const backend = fileKeyBackend(dir);
    await backend.set("k1", "v1");
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "k1")).mode & 0o777).toBe(0o600);
  });
});

describe("host identity", () => {
  test("stable across calls and mismatch throws", async () => {
    const dir = tmpDir();
    const backend = fileKeyBackend(join(dir, "keys"));
    const first = await loadOrCreateHostIdentity(join(dir, "state"), backend);
    const second = await loadOrCreateHostIdentity(join(dir, "state"), backend);
    expect(second).toEqual(first);
    expect(readFileSync(join(dir, "state", "host.pub"), "utf8").trim()).toBe(first.publicKey);
    const other = generateKeyPair();
    writeFileSync(join(dir, "state", "host.pub"), other.publicKey);
    expect(loadOrCreateHostIdentity(join(dir, "state"), backend)).rejects.toThrow();
  });
});

describe("client store", () => {
  test("pair, list, rename and revoke write events and reload sees the same state", () => {
    const dir = tmpDir();
    const db = openLog(":memory:");
    try {
      const { store } = ClientStore.load(dir, db);
      const a = store.pair(db, { name: "local", kind: "human", scopes: ["read", "operate", "approve", "admin"], publicKey: generateKeyPair().publicKey });
      const b = store.pair(db, { name: "agent-1", kind: "agent", scopes: ["read"], projects: ["/work"], publicKey: generateKeyPair().publicKey });
      const renamed = store.rename(db, b.clientId, "agent-2");
      expect(renamed.name).toBe("agent-2");
      expect(store.revoke(db, "local")).toBe(a.clientId);
      const kinds = readRun(db, CLIENTS_RUN_ID).map((e) => e.kind);
      expect(kinds).toEqual(["client.paired", "client.paired", "client.renamed", "client.revoked"]);
      const reloaded = ClientStore.load(dir, db);
      expect(reloaded.rejected).toEqual([]);
      expect(reloaded.store.list().map((r) => r.name)).toEqual(["agent-2"]);
    } finally {
      db.close();
    }
  });

  test("hand-written and revoked records are rejected and secrets stay out of the log", () => {
    const dir = tmpDir();
    const db = openLog(":memory:");
    try {
      const kp = generateKeyPair();
      const ghostKey = generateKeyPair().publicKey;
      const { store } = ClientStore.load(dir, db);
      const rec = store.pair(db, { name: "c1", kind: "agent", scopes: ["read"], publicKey: kp.publicKey });
      writeFileSync(
        join(dir, "clients.json"),
        JSON.stringify([{ ...rec, clientId: "ffff", name: "sneaky", publicKey: ghostKey }]),
      );
      const tampered = ClientStore.load(dir, db);
      expect(tampered.store.get("ffff")).toBeNull();
      expect(tampered.rejected.map((r) => r.clientId)).toEqual(["ffff"]);
      store.revoke(db, rec.clientId);
      writeFileSync(join(dir, "clients.json"), JSON.stringify([rec]));
      const afterRevoke = ClientStore.load(dir, db);
      expect(afterRevoke.store.get(rec.clientId)).toBeNull();
      expect(afterRevoke.rejected.map((r) => r.clientId).length).toBeGreaterThan(0);
      const texts = readRun(db, CLIENTS_RUN_ID).map((e) => e.payload);
      for (const text of texts) {
        expect(JSON.parse(text)).not.toHaveProperty("privateKey");
        expect(text).not.toContain(kp.privateKey);
      }
      expect(readFileSync(join(dir, "clients.json"), "utf8")).not.toContain(kp.privateKey);
    } finally {
      db.close();
    }
  });

  test("tool and model actors cannot append client events", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, CLIENTS_RUN_ID, { tier: "direct", profile: "coding" });
      for (const actor of ["tool", "model"] as const) {
        expect(() => appendEvent(db, CLIENTS_RUN_ID, "client.paired", {}, { actor })).toThrow();
      }
    } finally {
      db.close();
    }
  });

  test("pair rejects duplicates and bad input", () => {
    const dir = tmpDir();
    const db = openLog(":memory:");
    try {
      const { store } = ClientStore.load(dir, db);
      const pub = generateKeyPair().publicKey;
      store.pair(db, { name: "c1", kind: "human", scopes: ["read"], publicKey: pub });
      expect(() => store.pair(db, { name: "c1", kind: "human", scopes: ["read"], publicKey: generateKeyPair().publicKey })).toThrow();
      expect(() => store.pair(db, { name: "c2", kind: "human", scopes: ["read"], publicKey: pub })).toThrow();
      expect(() => store.pair(db, { name: "bad name!", kind: "human", scopes: ["read"], publicKey: generateKeyPair().publicKey })).toThrow();
      expect(() => store.pair(db, { name: "c3", kind: "human", scopes: ["read"], publicKey: "nope" })).toThrow();
      expect(() => store.rename(db, "c1", "bad name!")).toThrow();
      expect(() => store.revoke(db, "missing")).toThrow();
    } finally {
      db.close();
    }
  });

  test("ensureLocalClient pairs once and returns the same credential", async () => {
    const dir = tmpDir();
    const stateDir = join(dir, "state");
    const db = openLog(":memory:");
    try {
      const backend = fileKeyBackend(join(dir, "keys"));
      const identity = await loadOrCreateHostIdentity(stateDir, backend);
      const first = await ensureLocalClient(stateDir, db, backend, identity);
      expect(first.daemonId).toBe(identity.daemonId);
      expect(first.hostFingerprint).toBe(identity.fingerprint);
      const second = await ensureLocalClient(stateDir, db, backend, identity);
      expect(second).toEqual(first);
      const { store } = ClientStore.load(stateDir, db);
      const found = store.get(first.clientId);
      expect(found?.kind).toBe("human");
      expect(found?.scopes).toEqual(["read", "operate", "approve", "admin"]);
    } finally {
      db.close();
    }
  });
});

describe("credential files", () => {
  test("parse round trips and rejects bad input", () => {
    const kp = generateKeyPair();
    const cred = { daemonId: "d1", clientId: "c1", privateKey: kp.privateKey, hostFingerprint: fingerprint(kp.publicKey) };
    expect(parseCredential(serializeCredential(cred))).toEqual(cred);
    for (const bad of ["", "{", "[]", "null", JSON.stringify({ ...cred, extra: 1 }), JSON.stringify({ daemonId: "d1" })]) {
      expect(() => parseCredential(bad)).toThrow();
    }
  });

  test("writing over an existing file fails", () => {
    const dir = tmpDir();
    const path = join(dir, "cred.json");
    const kp = generateKeyPair();
    const cred = { daemonId: "d1", clientId: "c1", privateKey: kp.privateKey, hostFingerprint: fingerprint(kp.publicKey) };
    writeCredentialFile(path, cred);
    expect(() => writeCredentialFile(path, cred)).toThrow();
    expect(readCredentialFile(path)).toEqual(cred);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

describe("scope table", () => {
  test("every registry request method is mapped and unknown means deny", () => {
    const requests = Object.entries(REGISTRY)
      .filter(([, entry]) => entry.direction === "request")
      .map(([name]) => name);
    expect(new Set(Object.keys(METHOD_SCOPES))).toEqual(new Set(requests));
    expect(requiredScope("initialize")).toBeNull();
    expect(requiredScope("authenticate")).toBeNull();
    expect(requiredScope("nope.missing")).toBeUndefined();
    expect(requiredScope("sessions.get")).toBe("read");
    expect(requiredScope("clients.add")).toBe("admin");
  });
});
