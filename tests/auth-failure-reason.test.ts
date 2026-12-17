import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { openLog, readRun } from "../src/core/event-log.ts";
import { connectLocal } from "../src/client/index.ts";
import { loadLocalCredential } from "../src/client/credentials.ts";
import { MAX_AUTH_FAILURE_EVENTS } from "../src/daemon/auth/daemon-auth.ts";
import { fingerprint, generateKeyPair } from "../src/daemon/auth/handshake.ts";
import { defaultKeyBackend } from "../src/daemon/auth/key-store.ts";
import { startDaemon } from "../src/daemon/server.ts";
import type { Credential } from "../src/daemon/auth/credential.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

const INFO = { name: "test", version: "0", kind: "human" } as const;

async function boot() {
  const dir = mkdtempSync(join(tmpdir(), "lma-authfail-"));
  dirs.push(dir);
  const db = openLog(":memory:");
  const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir: dir, db, pollMs: 10 });
  const local = await loadLocalCredential(dir, await defaultKeyBackend());
  if (local === null) throw new Error("no local credential");
  const close = async () => {
    await daemon.close();
    db.close();
  };
  return { dir, db, local, close };
}

function failures(db: ReturnType<typeof openLog>): { clientId: string; reason: string }[] {
  return readRun(db, "daemon-clients")
    .filter((e) => e.kind === "client.auth_failed")
    .map((e) => JSON.parse(e.payload) as { clientId: string; reason: string });
}

describe("auth failure reason", () => {
  test("an unknown client id is logged as unknown_client", async () => {
    const h = await boot();
    try {
      const forged: Credential = { ...h.local, clientId: randomBytes(8).toString("hex"), privateKey: generateKeyPair().privateKey };
      await expect(connectLocal({ stateDir: h.dir, credential: forged }, INFO)).rejects.toThrow("authentication failed");
      expect(failures(h.db)).toEqual([{ clientId: forged.clientId, reason: "unknown_client" }]);
    } finally {
      await h.close();
    }
  });

  test("a known client id with the wrong key is logged as bad_signature", async () => {
    const h = await boot();
    try {
      const wrongKey: Credential = { ...h.local, privateKey: generateKeyPair().privateKey };
      await expect(connectLocal({ stateDir: h.dir, credential: wrongKey }, INFO)).rejects.toThrow("authentication failed");
      expect(failures(h.db)).toEqual([{ clientId: h.local.clientId, reason: "bad_signature" }]);
    } finally {
      await h.close();
    }
  });

  test("a successful login logs no failure", async () => {
    const h = await boot();
    try {
      expect(h.local.hostFingerprint).toBe(fingerprint(readFileSync(join(h.dir, "host.pub"), "utf8").trim()));
      const client = await connectLocal({ stateDir: h.dir }, INFO);
      await client.close();
      expect(failures(h.db)).toEqual([]);
    } finally {
      await h.close();
    }
  });

  test("failure events stop at the cap", async () => {
    const h = await boot();
    try {
      const wrongKey: Credential = { ...h.local, privateKey: generateKeyPair().privateKey };
      for (let i = 0; i < MAX_AUTH_FAILURE_EVENTS + 5; i++) {
        await expect(connectLocal({ stateDir: h.dir, credential: wrongKey }, INFO)).rejects.toThrow("authentication failed");
      }
      expect(failures(h.db).length).toBe(MAX_AUTH_FAILURE_EVENTS);
    } finally {
      await h.close();
    }
  });
});
