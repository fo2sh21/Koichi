import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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

async function nextAsk(client: RpcClient, turnId: string): Promise<{ askId: string; argHash: string }> {
  for (;;) {
    const n = await client.notif();
    if (n.method !== "event") continue;
    const item = n.params["item"] as Record<string, unknown>;
    if (item["turnId"] !== turnId) continue;
    if (item["type"] === "ask.opened") {
      return { askId: item["askId"] as string, argHash: (item["argHash"] as string) ?? "" };
    }
    if (item["type"] === "turn.ended") throw new Error(`turn ended before any ask opened: ${JSON.stringify(item)}`);
  }
}

function answeredProvenance(db: ReturnType<typeof openLog>): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const runIds = db.query("select distinct run_id as runId from events").all() as Array<{ runId: string }>;
  for (const { runId } of runIds) {
    for (const e of readRun(db, runId)) {
      if (e.kind !== "approval.answered") continue;
      out.push((JSON.parse(e.payload) as { provenance: Record<string, unknown> }).provenance);
    }
  }
  return out;
}

describe("au-3: approval provenance must be server-set, never client-stamped", () => {
  test("agent ask_user answer with forged via is recorded verbatim in the approval log", async () => {
    const base = scratch("lma-au3-");
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    const provider = scripted((turn) =>
      turn === 0
        ? { proposals: [{ tool: "ask_user", args: { question: "Which option?", options: ["A", "B"] } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
        : { finalAnswer: "picked!", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const db = openLog(":memory:");
    const { store } = ClientStore.load(stateDir, db);
    const kp = generateKeyPair();
    const rec = store.pair(db, { name: "agent", kind: "agent", scopes: ["read", "operate", "approve"], publicKey: kp.publicKey });
    const daemon = await startDaemon({ catalog: defaultCatalog(),
      stateDir,
      db,
      providerFactory: () => provider,
      pollMs: 25,
      requireAuth: true,
      keyBackend: fileKeyBackend(join(stateDir, "keys")),
    });
    const rpc = await authedClient(stateDir, daemon.endpoint, "agent", "agent", rec.clientId, kp.privateKey);
    try {
      rpc.call("sessions.create", { projectRoot: root, mode: "build" }, 10);
      const sessionId = ((await rpc.reply())["result"] as { session: { sessionId: string } }).session.sessionId;
      rpc.call("sessions.subscribe", { sessionId }, 11);
      await rpc.reply();
      rpc.call("prompt", { sessionId, text: "decide" }, 12);
      const turnId = ((await rpc.reply())["result"] as { turnId: string }).turnId;
      const ask = await nextAsk(rpc, turnId);
      rpc.call("askUser.respond", { sessionId, askId: ask.askId, answer: "A", via: "forged-relay" }, 13);
      const answered = await rpc.reply();
      expect("result" in answered).toBe(true);
      const logged = answeredProvenance(db);
      const forged = logged.find((p) => p["via"] === "forged-relay");
      expect(forged, "owner decision: via stays an untrusted client label, recorded verbatim").toBeDefined();
      expect(forged?.["kind"]).toBe("agent");
      expect(forged?.["human"]).toBe(false);
    } finally {
      rpc.close();
      await daemon.close();
      db.close();
    }
  });

  test("agent approvals.respond stamps autoApprovedBy exec-policy and it lands in the log", async () => {
    const base = scratch("lma-au3b-");
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    const provider = scripted(() => ({ finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 }));
    const db = openLog(":memory:");
    const { store } = ClientStore.load(stateDir, db);
    const kp = generateKeyPair();
    const rec = store.pair(db, { name: "agent", kind: "agent", scopes: ["read", "operate", "approve"], publicKey: kp.publicKey });
    const daemon = await startDaemon({ catalog: defaultCatalog(),
      stateDir,
      db,
      providerFactory: () => provider,
      pollMs: 25,
      requireAuth: true,
      keyBackend: fileKeyBackend(join(stateDir, "keys")),
    });
    const rpc = await authedClient(stateDir, daemon.endpoint, "agent", "agent", rec.clientId, kp.privateKey);
    try {
      rpc.call("sessions.create", { projectRoot: root, mode: "build" }, 10);
      const sessionId = ((await rpc.reply())["result"] as { session: { sessionId: string } }).session.sessionId;
      rpc.call("files.write", { sessionId, path: ".github/workflows/ci.yml", content: "jobs: {}\n" }, 11);
      const writeErr = await rpc.reply();
      expect("error" in writeErr).toBe(true);
      const askId = (writeErr["error"] as { data: { askId: string } }).data.askId;
      rpc.call(
        "approvals.respond",
        {
          sessionId,
          askId,
          argHash: argHash("write_file", { path: ".github/workflows/ci.yml", content: "jobs: {}\n" }),
          decision: "deny",
          autoApprovedBy: "exec-policy",
        },
        12,
      );
      const denied = await rpc.reply();
      expect("result" in denied).toBe(true);
      const logged = answeredProvenance(db);
      const forged = logged.find((p) => p["autoApprovedBy"] === "exec-policy");
      expect(forged, "client-supplied autoApprovedBy must not be recorded in the approval log").toBeUndefined();
    } finally {
      rpc.close();
      await daemon.close();
      db.close();
    }
  });
});
