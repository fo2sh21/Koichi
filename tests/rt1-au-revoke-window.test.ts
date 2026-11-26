import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  rpc.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name, version: "0", kind }, capabilities: [], nonce }, 1);
  const hello = await rpc.reply();
  const challenge = (hello["result"] as { challenge: string }).challenge;
  rpc.call("authenticate", { clientId: cred.clientId, signature: sign(cred.privateKey, clientProofPayload({ challenge, clientNonce: nonce, hostFingerprint: cred.hostFingerprint, clientId: cred.clientId })) }, 2);
  const authed = await rpc.reply();
  if (!("result" in authed)) throw new Error("auth failed");
  return rpc;
}

describe("au-2b: revoke closes the revoked client's connections at once", () => {
  test("no request on the revoked connection succeeds after clients.revoke returns", async () => {
    const base = scratch("lma-au2b-");
    const stateDir = join(base, "state");
    const db = openLog(":memory:");
    const { store } = ClientStore.load(stateDir, db);
    const vkp = generateKeyPair();
    const victim = store.pair(db, { name: "victim", kind: "human", scopes: ["read", "operate", "approve"], publicKey: vkp.publicKey });
    const akp = generateKeyPair();
    const admin = store.pair(db, { name: "admin", kind: "human", scopes: ["read", "operate", "approve", "admin"], publicKey: akp.publicKey });
    const daemon = await startDaemon({ stateDir, db, pollMs: 25, requireAuth: true, keyBackend: fileKeyBackend(join(stateDir, "keys")) });
    const vrpc = await authedClient(stateDir, daemon.endpoint, "victim", "human", victim.clientId, vkp.privateKey);
    const arpc = await authedClient(stateDir, daemon.endpoint, "admin", "human", admin.clientId, akp.privateKey);
    try {
      arpc.call("clients.revoke", { client: victim.clientId }, 20);
      expect("result" in (await arpc.reply())).toBe(true);
      for (let i = 0; i < 10; i++) vrpc.call("sessions.list", {}, 100 + i);
      let successes = 0;
      for (let i = 0; i < 10; i++) {
        try {
          const r = await vrpc.reply();
          if ("result" in r) successes++;
        } catch { break; }
      }
      expect(successes, "revoked connection served requests after revoke returned").toBe(0);
    } finally {
      vrpc.close();
      arpc.close();
      await daemon.close();
      db.close();
    }
  });
});
