import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectLocal } from "../src/client/index.ts";
import { openLog } from "../src/core/event-log.ts";
import { serializeCredential } from "../src/daemon/auth/credential.ts";
import { generateKeyPair } from "../src/daemon/auth/handshake.ts";
import { fileKeyBackend } from "../src/daemon/auth/key-store.ts";
import { programKeyName } from "../src/daemon/auth/program-credential.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { runClientsCommand } from "../src/runtime/clients-cmd.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const roots: string[] = [];
const savedKeyDir = process.env.KOICHI_KEY_DIR;

afterAll(() => {
  if (savedKeyDir === undefined) delete process.env.KOICHI_KEY_DIR;
  else process.env.KOICHI_KEY_DIR = savedKeyDir;
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const INFO = { name: "test", version: "0", kind: "human" } as const;

describe("revoking a connected program removes its stored key", () => {
  test("clients revoke deletes the program key and tolerates a missing one", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-program-revoke-"));
    roots.push(base);
    const stateDir = join(base, "state");
    const keyDir = join(base, "keys");
    process.env.KOICHI_KEY_DIR = keyDir;
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, pollMs: 10 });
    const admin = await connectLocal({ stateDir }, INFO);
    try {
      const keys = generateKeyPair();
      const added = await admin.request<{ client: { clientId: string } }>("clients.add", {
        name: "editor",
        kind: "agent",
        scopes: ["read", "operate", "approve", "admin"],
        publicKey: keys.publicKey,
        actsAsUser: true,
      });
      const keyFile = join(keyDir, programKeyName(added.client.clientId));
      await fileKeyBackend(keyDir).set(
        programKeyName(added.client.clientId),
        serializeCredential({
          daemonId: "d",
          clientId: added.client.clientId,
          privateKey: keys.privateKey,
          hostFingerprint: "sha256:x",
        }),
      );
      expect(existsSync(keyFile)).toBe(true);
      const out: string[] = [];
      const io = { stdout: (s: string) => out.push(s), stderr: (s: string) => out.push(s) };
      const res = await runClientsCommand(["revoke", "editor"], { stateDir, io });
      expect(res.exitCode).toBe(0);
      expect(existsSync(keyFile)).toBe(false);
      expect(out.join("")).toContain("revoked");

      const keys2 = generateKeyPair();
      const second = await admin.request<{ client: { clientId: string } }>("clients.add", {
        name: "nokey",
        kind: "agent",
        scopes: ["read"],
        publicKey: keys2.publicKey,
        actsAsUser: true,
      });
      expect(existsSync(join(keyDir, programKeyName(second.client.clientId)))).toBe(false);
      const res2 = await admin.request<{ clientId: string }>("clients.revoke", { client: "nokey" });
      expect(res2.clientId).toBe(second.client.clientId);
    } finally {
      await admin.close();
      await daemon.close();
      db.close();
    }
  });
});
