import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectLocal, type DaemonClient } from "../src/client/index.ts";
import { openLog } from "../src/core/event-log.ts";
import type { Credential } from "../src/daemon/auth/credential.ts";
import { fingerprint, generateKeyPair } from "../src/daemon/auth/handshake.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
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

async function refused(p: Promise<unknown>): Promise<{ code?: unknown; message: string }> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  if (err === null) throw new Error("expected an error");
  return { code: (err as { code?: unknown }).code, message: err instanceof Error ? err.message : String(err) };
}

describe("a project-limited client cannot administer clients", () => {
  test("list, rename and revoke are refused for a limited program; local and unlimited programs still work", async () => {
    const base = mkdtempSync(join(tmpdir(), "limited-client-admin-"));
    roots.push(base);
    const projA = join(base, "projA");
    const stateDir = join(base, "state");
    mkdirSync(projA);
    mkdirSync(stateDir);
    process.env.KOICHI_KEY_DIR = join(base, "keys");
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, pollMs: 10 });
    const clients: DaemonClient[] = [];
    try {
      const local = await connectLocal({ stateDir }, INFO);
      clients.push(local);
      const host = local.hello["host"] as { daemonId: string; publicKey: string };
      const add = async (name: string, projects?: string[]) => {
        const keys = generateKeyPair();
        const added = await local.request<{ client: { clientId: string } }>("clients.add", {
          name,
          kind: "agent",
          scopes: [...ALL],
          ...(projects === undefined ? {} : { projects }),
          publicKey: keys.publicKey,
          actsAsUser: true,
        });
        const credential: Credential = { daemonId: host.daemonId, clientId: added.client.clientId, privateKey: keys.privateKey, hostFingerprint: fingerprint(host.publicKey) };
        const connection = await connectLocal({ stateDir, credential }, { name: `${name}-app`, version: "0", kind: "agent" });
        clients.push(connection);
        return connection;
      };
      const limited = await add("limited", [projA]);
      const unlimited = await add("unlimited");

      for (const [method, params] of [
        ["clients.list", {}],
        ["clients.rename", { client: "unlimited", name: "stolen" }],
        ["clients.revoke", { client: "local" }],
      ] as const) {
        const err = await refused(limited.request(method, params));
        expect(err.code).toBe(ERROR_CODES.forbidden_scope);
        expect(err.message).toContain("kept to some of them");
      }

      expect((await unlimited.request<{ clients: unknown[] }>("clients.list", {})).clients.length).toBeGreaterThan(0);
      await local.request("clients.rename", { client: "limited", name: "limited-renamed" });
      await local.request("clients.rename", { client: "unlimited", name: "unlimited-renamed" });
      expect((await unlimited.request<{ clients: unknown[] }>("clients.list", {})).clients.length).toBeGreaterThan(0);
    } finally {
      for (const c of clients.reverse()) await c.close().catch(() => undefined);
      await daemon.close();
      db.close();
    }
  });
});
