import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { ClientStore } from "../src/daemon/auth/client-store.ts";
import { clientProofPayload, fingerprint, generateKeyPair, newNonce, sign } from "../src/daemon/auth/handshake.ts";
import { fileKeyBackend } from "../src/daemon/auth/key-store.ts";
import type { Credential } from "../src/daemon/auth/credential.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { argHash } from "../src/gateway/grants.ts";
import { scripted } from "./scripted-provider.ts";
import { attach, createSession, dial, type RpcClient } from "./daemon-rpc.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(prefix: string): { base: string; root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, ".vscode"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, ".vscode", "settings.json"), JSON.stringify({ note: "seed" }));
  return { base, root, stateDir };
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

function approvalAnswered(db: ReturnType<typeof openLog>): Array<{ askId: string; decision: string; provenance: Record<string, unknown> }> {
  const out: Array<{ askId: string; decision: string; provenance: Record<string, unknown> }> = [];
  const runIds = db.query("select distinct run_id as runId from events").all() as Array<{ runId: string }>;
  for (const { runId } of runIds) {
    for (const e of readRun(db, runId)) {
      if (e.kind !== "approval.answered") continue;
      const payload = JSON.parse(e.payload) as { askId: string; decision: string; provenance: Record<string, unknown> };
      out.push(payload);
    }
  }
  return out;
}

const WRITE_PATH = ".github/workflows/ci.yml";
const WRITE_CONTENT = "jobs: {}\n";

async function raiseHumanOnlyAsk(rpc: RpcClient, sessionId: string): Promise<string> {
  rpc.call("files.write", { sessionId, path: WRITE_PATH, content: WRITE_CONTENT }, 12);
  const writeErr = await rpc.reply();
  const askId = (writeErr["error"] as { data?: { askId?: string } } | undefined)?.data?.askId;
  if (typeof askId !== "string") throw new Error(`files.write did not pause with an askId: ${JSON.stringify(writeErr)}`);
  return askId;
}

function writeHash(): string {
  return argHash("write_file", { path: WRITE_PATH, content: WRITE_CONTENT });
}

describe("rt-asks as-1: autoApprovedBy is attacker-controlled and lands in the audit log", () => {
  test("agent deny with forged autoApprovedBy is accepted and logged with exec-policy", async () => {
    const { root, stateDir } = scratch("lma-rt-as1a-");
    const agentKp = generateKeyPair();
    const db = openLog(":memory:");
    const { store } = ClientStore.load(stateDir, db);
    const agentRec = store.pair(db, { name: "rt-agent", kind: "agent", scopes: ["read", "operate", "approve"], publicKey: agentKp.publicKey });
    const daemon = await startDaemon({ catalog: defaultCatalog(),
      stateDir,
      db,
      providerFactory: () => scripted([]),
      pollMs: 25,
      requireAuth: true,
      keyBackend: fileKeyBackend(join(stateDir, "keys")),
    });
    const rpc = await authedClient(stateDir, daemon.endpoint, "rt-agent", "agent", agentRec.clientId, agentKp.privateKey);
    try {
      const sessionId = await createSession(rpc, 10, root, "build");
      const askId = await raiseHumanOnlyAsk(rpc, sessionId);
      rpc.call(
        "approvals.respond",
        { sessionId, askId, argHash: writeHash(), decision: "deny", reason: "agent says no", autoApprovedBy: "exec-policy" },
        14,
      );
      expect(await rpc.reply()).toMatchObject({ result: { accepted: true } });
      const answers = approvalAnswered(db);
      expect(answers).toHaveLength(1);
      // SAFE: the daemon must not persist an attacker-supplied exec-policy claim
      // from a connection that is not exec.
      expect(answers[0].provenance["autoApprovedBy"]).toBeUndefined();
    } finally {
      rpc.close();
      await daemon.close();
      db.close();
    }
  });

  test("human deny with autoApprovedBy self-downgrades to non-human", async () => {
    const { root, stateDir } = scratch("lma-rt-as1b-");
    const humanKp = generateKeyPair();
    const db = openLog(":memory:");
    const { store } = ClientStore.load(stateDir, db);
    const humanRec = store.pair(db, { name: "rt-human", kind: "human", scopes: ["read", "operate", "approve"], publicKey: humanKp.publicKey });
    const daemon = await startDaemon({ catalog: defaultCatalog(),
      stateDir,
      db,
      providerFactory: () => scripted([]),
      pollMs: 25,
      requireAuth: true,
      keyBackend: fileKeyBackend(join(stateDir, "keys")),
    });
    const rpc = await authedClient(stateDir, daemon.endpoint, "rt-human", "human", humanRec.clientId, humanKp.privateKey);
    try {
      const sessionId = await createSession(rpc, 10, root, "build");
      const askId = await raiseHumanOnlyAsk(rpc, sessionId);
      rpc.call(
        "approvals.respond",
        { sessionId, askId, argHash: writeHash(), decision: "deny", reason: "owner says no", autoApprovedBy: "exec-policy" },
        14,
      );
      expect(await rpc.reply()).toMatchObject({ result: { accepted: true } });
      const answers = approvalAnswered(db);
      expect(answers).toHaveLength(1);
      // SAFE: any answer carrying autoApprovedBy self-downgrades to human:false,
      // so it can never satisfy the human-only gate, by design.
      expect(answers[0].provenance["human"]).toBe(false);
    } finally {
      rpc.close();
      await daemon.close();
      db.close();
    }
  });

  test("control: agent once on the human-only ask is still refused (gate holds)", async () => {
    const { root, stateDir } = scratch("lma-rt-as1c-");
    const agentKp = generateKeyPair();
    const db = openLog(":memory:");
    const { store } = ClientStore.load(stateDir, db);
    const agentRec = store.pair(db, { name: "rt-agent", kind: "agent", scopes: ["read", "operate", "approve"], publicKey: agentKp.publicKey });
    const daemon = await startDaemon({ catalog: defaultCatalog(),
      stateDir,
      db,
      providerFactory: () => scripted([]),
      pollMs: 25,
      requireAuth: true,
      keyBackend: fileKeyBackend(join(stateDir, "keys")),
    });
    const rpc = await authedClient(stateDir, daemon.endpoint, "rt-agent", "agent", agentRec.clientId, agentKp.privateKey);
    try {
      const sessionId = await createSession(rpc, 10, root, "build");
      const askId = await raiseHumanOnlyAsk(rpc, sessionId);
      rpc.call(
        "approvals.respond",
        { sessionId, askId, argHash: writeHash(), decision: "once", autoApprovedBy: "exec-policy" },
        14,
      );
      const reply = await rpc.reply();
      expect("error" in reply).toBe(true);
      expect((reply["error"] as { code: number }).code).toBe(-32002);
    } finally {
      rpc.close();
      await daemon.close();
      db.close();
    }
  });
});
