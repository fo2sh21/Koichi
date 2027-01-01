import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { ClientStore } from "../src/daemon/auth/client-store.ts";
import { serializeCredential, type Credential } from "../src/daemon/auth/credential.ts";
import { fileKeyBackend } from "../src/daemon/auth/key-store.ts";
import { loadProgramCredential, programKeyName } from "../src/daemon/auth/program-credential.ts";
import { generateKeyPair } from "../src/daemon/auth/handshake.ts";

const roots: string[] = [];
const savedKeyDir = process.env.KOICHI_KEY_DIR;

afterAll(() => {
  if (savedKeyDir === undefined) delete process.env.KOICHI_KEY_DIR;
  else process.env.KOICHI_KEY_DIR = savedKeyDir;
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function scratch(): { stateDir: string; keyDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-program-cred-"));
  roots.push(base);
  const stateDir = join(base, "state");
  const keyDir = join(base, "keys");
  process.env.KOICHI_KEY_DIR = keyDir;
  return { stateDir, keyDir };
}

describe("loadProgramCredential", () => {
  test("returns the stored credential of a connected program", async () => {
    const { stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      const { store } = ClientStore.load(stateDir, db);
      const rec = store.pair(db, {
        name: "editor",
        kind: "agent",
        scopes: ["read"],
        publicKey: generateKeyPair().publicKey,
        actsAsUser: true,
      });
      const cred: Credential = {
        daemonId: "daemon-1",
        clientId: rec.clientId,
        privateKey: "privkeyshape",
        hostFingerprint: "sha256:abc",
      };
      await fileKeyBackend(process.env.KOICHI_KEY_DIR!).set(programKeyName(rec.clientId), serializeCredential(cred));
      const res = await loadProgramCredential(stateDir, "editor");
      expect(res).toEqual({ ok: true, credential: cred });
    } finally {
      db.close();
    }
  });

  test("names koichi connect when the program or key is missing", async () => {
    const { stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      const { store } = ClientStore.load(stateDir, db);
      const plain = store.pair(db, { name: "plain", kind: "agent", scopes: ["read"], publicKey: generateKeyPair().publicKey });
      store.pair(db, {
        name: "other",
        kind: "agent",
        scopes: ["read"],
        publicKey: generateKeyPair().publicKey,
        actsAsUser: true,
      });
      for (const name of ["nobody", "plain", "other"]) {
        const res = await loadProgramCredential(stateDir, name);
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.error).toContain(`koichi connect ${name}`);
      }
      await fileKeyBackend(process.env.KOICHI_KEY_DIR!).set(programKeyName(plain.clientId), "{}");
      const bad = await loadProgramCredential(stateDir, "other");
      expect(bad.ok).toBe(false);
    } finally {
      db.close();
    }
  });

  test("a missing clients file is reported with the connect hint", async () => {
    const { stateDir } = scratch();
    const res = await loadProgramCredential(stateDir, "absent");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("koichi connect absent");
  });
});
