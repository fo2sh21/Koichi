import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectLocal } from "../src/client/index.ts";
import { openLog } from "../src/core/event-log.ts";
import type { Credential } from "../src/daemon/auth/credential.ts";
import { fingerprint, generateKeyPair } from "../src/daemon/auth/handshake.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const roots: string[] = [];
const savedKeyDir = process.env.KOICHI_KEY_DIR;
afterAll(() => {
  if (savedKeyDir === undefined) delete process.env.KOICHI_KEY_DIR;
  else process.env.KOICHI_KEY_DIR = savedKeyDir;
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const INFO = { name: "test", version: "0", kind: "human" } as const;
const ALL = ["read", "operate", "approve", "admin"] as const;

describe("client records name the connected program", () => {
  test("paired, renamed and revoked carry program when a program acted and omit it when the person did", async () => {
    const base = mkdtempSync(join(tmpdir(), "client-record-program-"));
    roots.push(base);
    const stateDir = join(base, "state");
    process.env.KOICHI_KEY_DIR = join(base, "keys");
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, pollMs: 10 });
    let program: Awaited<ReturnType<typeof connectLocal>> | null = null;
    try {
      const local = await connectLocal({ stateDir }, INFO);
      try {
        const host = local.hello["host"] as { daemonId: string; publicKey: string };
        const keys = generateKeyPair();
        const added = await local.request<{ client: { clientId: string } }>("clients.add", {
          name: "prog",
          kind: "agent",
          scopes: [...ALL],
          publicKey: keys.publicKey,
          actsAsUser: true,
        });
        const credential: Credential = { daemonId: host.daemonId, clientId: added.client.clientId, privateKey: keys.privateKey, hostFingerprint: fingerprint(host.publicKey) };
        program = await connectLocal({ stateDir, credential }, { name: "prog-app", version: "0", kind: "agent" });

        const events = (kind: string): { actor: string; payload: Record<string, unknown> }[] =>
          (db.query("SELECT actor, payload FROM events WHERE kind = ? ORDER BY id").all(kind) as { actor: string; payload: string }[]).map((r) => ({
            actor: r.actor,
            payload: JSON.parse(r.payload) as Record<string, unknown>,
          }));

        const helperKey = generateKeyPair().publicKey;
        await program.request("clients.add", { name: "helper", kind: "agent", scopes: ["read"], publicKey: helperKey });
        expect(events("client.paired").at(-1)).toMatchObject({ actor: "user", payload: { name: "helper", program: "prog" } });
        await program.request("clients.rename", { client: "helper", name: "helper2" });
        expect(events("client.renamed").at(-1)).toMatchObject({ actor: "user", payload: { oldName: "helper", newName: "helper2", program: "prog" } });
        await program.request("clients.revoke", { client: "helper2" });
        expect(events("client.revoked").at(-1)).toMatchObject({ actor: "user", payload: { name: "helper2", program: "prog" } });

        await local.request("clients.add", { name: "mine", kind: "agent", scopes: ["read"], publicKey: generateKeyPair().publicKey });
        expect(events("client.paired").at(-1)?.payload).not.toHaveProperty("program");
      } finally {
        await local.close();
      }
    } finally {
      await program?.close().catch(() => undefined);
      await daemon.close();
      db.close();
    }
  });
});
