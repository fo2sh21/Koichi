import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientRpcError, connectLocal, loadLocalCredential } from "../src/client/index.ts";
import { openLog } from "../src/core/event-log.ts";
import { generateKeyPair } from "../src/daemon/auth/handshake.ts";
import { fileKeyBackend } from "../src/daemon/auth/key-store.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";

const INFO = { name: "e2e", version: "0.0.0", kind: "human" as const };
let daemon: Daemon | null = null;
const dirs: string[] = [];

afterEach(async () => {
  if (daemon) await daemon.close();
  daemon = null;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function boot(): Promise<{ stateDir: string; backend: ReturnType<typeof fileKeyBackend> }> {
  const stateDir = mkdtempSync(join(tmpdir(), "auth-e2e-"));
  const keys = mkdtempSync(join(tmpdir(), "auth-e2e-keys-"));
  dirs.push(stateDir, keys);
  const backend = fileKeyBackend(keys);
  daemon = await startDaemon({ stateDir, db: openLog(":memory:"), requireAuth: true, keyBackend: backend, unauthTimeoutMs: 2000 });
  return { stateDir, backend };
}

test("real client authenticates with the local credential", async () => {
  const { stateDir, backend } = await boot();
  const client = await connectLocal({ stateDir, keyBackend: backend }, INFO);
  try {
    expect(client.auth?.scopes.sort()).toEqual(["admin", "approve", "operate", "read"]);
    const listed = await client.request<{ sessions: unknown[] }>("sessions.list", {});
    expect(Array.isArray(listed.sessions)).toBe(true);
  } finally {
    await client.close();
  }
});

test("real client with a wrong key is refused", async () => {
  const { stateDir, backend } = await boot();
  const cred = await loadLocalCredential(stateDir, backend);
  expect(cred).not.toBeNull();
  const forged = { ...cred!, privateKey: generateKeyPair().privateKey };
  const err = await connectLocal({ stateDir, credential: forged }, INFO).then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ClientRpcError);
  expect((err as ClientRpcError).code).toBe(ERROR_CODES.unauthorized);
});
