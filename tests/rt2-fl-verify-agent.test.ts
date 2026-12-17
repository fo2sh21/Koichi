import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { ClientStore } from "../src/daemon/auth/client-store.ts";
import { clientProofPayload, fingerprint, generateKeyPair, newNonce, sign } from "../src/daemon/auth/handshake.ts";
import { fileKeyBackend } from "../src/daemon/auth/key-store.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { scripted } from "../tests/scripted-provider.ts";
import { attach, dial, type RpcClient } from "../tests/daemon-rpc.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function eventsOf(db: ReturnType<typeof openLog>, kind: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const runIds = db.query("select distinct run_id as runId from events").all() as Array<{ runId: string }>;
  for (const { runId } of runIds) {
    for (const e of readRun(db, runId)) if (e.kind === kind) out.push(JSON.parse(e.payload) as Record<string, unknown>);
  }
  return out;
}

async function pairAgentRecord(stateDir: string, db: ReturnType<typeof openLog>) {
  const kp = generateKeyPair();
  const { store } = ClientStore.load(stateDir, db);
  const rec = store.pair(db, { name: "agent", kind: "agent", scopes: ["read", "operate", "approve"], publicKey: kp.publicKey });
  return { kp, clientId: rec.clientId };
}

async function authenticateAgent(daemonEndpoint: string, stateDir: string, kp: ReturnType<typeof generateKeyPair>, clientId: string): Promise<RpcClient> {
  const rpc = attach(await dial(daemonEndpoint));
  const hostPub = readFileSync(join(stateDir, "host.pub"), "utf8").trim();
  const nonce = newNonce();
  rpc.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name: "agent", version: "0", kind: "agent" }, capabilities: [], nonce }, 1);
  const challenge = ((await rpc.reply())["result"] as { challenge: string }).challenge;
  const proof = clientProofPayload({ challenge, clientNonce: nonce, hostFingerprint: fingerprint(hostPub), clientId });
  rpc.call("authenticate", { clientId, signature: sign(kp.privateKey, proof) }, 2);
  expect(await rpc.reply()).toHaveProperty("result");
  return rpc;
}

describe("fl-verify-agent: verification asks answered by agents are logged as non-human", () => {
  test("an approve-scope agent may confirm an effects_hash verification", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-fl-verify-agent-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const db = openLog(":memory:");
    const { kp, clientId } = await pairAgentRecord(stateDir, db);
    const provider = scripted((turn) =>
      turn === 0
        ? {
            proposals: [
              { tool: "write_file", args: { path: "v.txt", content: "v1" } },
              { tool: "run_cmd", args: { command: `node -e "require('fs').appendFileSync('v.txt','X')"` } },
            ],
            stopReason: "continue",
            tokensIn: 1,
            tokensOut: 1,
          }
        : { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const daemon = await startDaemon({ catalog: defaultCatalog(),
      stateDir,
      db,
      providerFactory: () => provider,
      pollMs: 25,
      requireAuth: true,
      keyBackend: fileKeyBackend(join(stateDir, "keys")),
    });
    const rpc = await authenticateAgent(daemon.endpoint, stateDir, kp, clientId);
    try {
      rpc.call("sessions.create", { projectRoot: root, mode: "build" }, 10);
      const sessionId = ((await rpc.reply())["result"] as { session: { sessionId: string } }).session.sessionId;
      rpc.call("sessions.subscribe", { sessionId }, 11);
      await rpc.reply();
      rpc.call("prompt", { sessionId, text: "write it then touch it" }, 12);
      const turnId = ((await rpc.reply())["result"] as { turnId: string }).turnId;
      const kinds: string[] = [];
      const replies: Array<{ kind: string; askId: string; reply: Record<string, unknown> }> = [];
      let ended: Record<string, unknown> | null = null;
      for (;;) {
        const msg = await rpc.notif();
        if (msg.method !== "event") continue;
        const item = msg.params["item"] as Record<string, unknown>;
        if (item["turnId"] !== turnId) continue;
        if (item["type"] === "ask.opened") {
          const kind = item["kind"] as string;
          kinds.push(kind);
          rpc.call(
            "approvals.respond",
            { sessionId, askId: item["askId"], argHash: (item["argHash"] as string) ?? "", decision: "once" },
            20 + kinds.length,
          );
          replies.push({ kind, askId: item["askId"] as string, reply: await rpc.reply() });
        }
        if (item["type"] === "turn.ended") {
          ended = item;
          break;
        }
      }
      expect(kinds).toContain("verification");
      const verification = replies.find((r) => r.kind === "verification")!;
      expect(verification.reply).toHaveProperty("result");
      const answered = eventsOf(db, "approval.answered").filter((e) => e["askId"] === verification.askId);
      expect(answered).toHaveLength(1);
      expect(answered[0]).toMatchObject({ provenance: { human: false } });
    } finally {
      rpc.close();
      await daemon.close();
      db.close();
    }
  });
});
