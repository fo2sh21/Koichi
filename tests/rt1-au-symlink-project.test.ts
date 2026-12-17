import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { ClientStore } from "../src/daemon/auth/client-store.ts";
import { clientProofPayload, fingerprint, generateKeyPair, newNonce, sign } from "../src/daemon/auth/handshake.ts";
import { fileKeyBackend } from "../src/daemon/auth/key-store.ts";
import type { Credential } from "../src/daemon/auth/credential.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { attach, dial, type RpcClient } from "./daemon-rpc.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(prefix: string): string {
  const base = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(base);
  mkdirSync(join(base, "proj"), { recursive: true });
  mkdirSync(join(base, "state"), { recursive: true });
  return base;
}

async function authedClient(
  stateDir: string,
  endpoint: string,
  name: string,
  kind: string,
  clientId: string,
  privateKey: string,
): Promise<RpcClient> {
  const daemonId = readFileSync(join(stateDir, "daemon-id"), "utf8").trim();
  const hostPub = readFileSync(join(stateDir, "host.pub"), "utf8").trim();
  const cred: Credential = { daemonId, clientId, privateKey, hostFingerprint: fingerprint(hostPub) };
  const rpc = attach(await dial(endpoint));
  const nonce = newNonce();
  rpc.call(
    "initialize",
    { protocolVersion: { min: 1, max: 1 }, client: { name, version: "0", kind }, capabilities: [], nonce },
    1,
  );
  const hello = await rpc.reply();
  const challenge = (hello["result"] as { challenge: string }).challenge;
  rpc.call(
    "authenticate",
    {
      clientId: cred.clientId,
      signature: sign(
        cred.privateKey,
        clientProofPayload({ challenge, clientNonce: nonce, hostFingerprint: cred.hostFingerprint, clientId: cred.clientId }),
      ),
    },
    2,
  );
  const authed = await rpc.reply();
  if (!("result" in authed)) throw new Error(`authenticate failed: ${JSON.stringify(authed["error"])}`);
  return rpc;
}

async function setupVictim(): Promise<{
  base: string;
  proj: string;
  outside: string;
  link: string;
  rpc: RpcClient;
  daemon: Awaited<ReturnType<typeof startDaemon>>;
  db: ReturnType<typeof openLog>;
}> {
  const base = scratch("lma-au1-");
  const proj = join(base, "proj");
  const outside = join(base, "outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "secret.txt"), "TOP-SECRET-OUTSIDE");
  const link = join(proj, "link");
  symlinkSync(outside, link, "junction");
  const stateDir = join(base, "state");
  const db = openLog(":memory:");
  const { store } = ClientStore.load(stateDir, db);
  const kp = generateKeyPair();
  const rec = store.pair(db, {
    name: "proj-agent",
    kind: "agent",
    scopes: ["read", "operate"],
    projects: [proj],
    publicKey: kp.publicKey,
  });
  const daemon = await startDaemon({ catalog: defaultCatalog(),
    stateDir,
    db,
    pollMs: 25,
    requireAuth: true,
    keyBackend: fileKeyBackend(join(stateDir, "keys")),
  });
  const rpc = await authedClient(stateDir, daemon.endpoint, "proj-agent", "agent", rec.clientId, kp.privateKey);
  return { base, proj, outside, link, rpc, daemon, db };
}

describe("au-1: symlink projectRoot escapes the project gate", () => {
  test("sessions.create refuses a projectRoot that resolves outside the client's projects", async () => {
    const { link, rpc, daemon, db } = await setupVictim();
    try {
      rpc.call("sessions.create", { projectRoot: link, mode: "build" }, 10);
      const res = await rpc.reply();
      expect("error" in res && res["error"] !== undefined, `session created outside projects: ${JSON.stringify(res["result"])}`).toBe(true);
    } finally {
      rpc.close();
      await daemon.close();
      db.close();
    }
  });

  test("a project-restricted client cannot read files outside its projects via a symlink session", async () => {
    const { link, rpc, daemon, db } = await setupVictim();
    try {
      rpc.call("sessions.create", { projectRoot: link, mode: "build" }, 10);
      const created = await rpc.reply();
      if (!("result" in created)) return;
      const sessionId = (created["result"] as { session: { sessionId: string } }).session.sessionId;
      rpc.call("files.read", { sessionId, path: "secret.txt" }, 11);
      const res = await rpc.reply();
      expect("error" in res && res["error"] !== undefined, `read leaked outside content: ${JSON.stringify(res["result"])}`).toBe(true);
    } finally {
      rpc.close();
      await daemon.close();
      db.close();
    }
  });
});
