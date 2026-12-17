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
import { argHash } from "../src/gateway/grants.ts";
import { scripted } from "./scripted-provider.ts";
import { attach, createSession, dial, initialize, type RpcClient } from "./daemon-rpc.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(prefix: string): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, ".vscode"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, ".vscode", "settings.json"), JSON.stringify({ note: "seed" }));
  return { root, stateDir };
}

function eventsOf(db: ReturnType<typeof openLog>, kind: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const runIds = db.query("select distinct run_id as runId from events").all() as Array<{ runId: string }>;
  for (const { runId } of runIds) {
    for (const e of readRun(db, runId)) if (e.kind === kind) out.push(JSON.parse(e.payload) as Record<string, unknown>);
  }
  return out;
}

async function nextAsk(client: RpcClient, turnId: string): Promise<{ askId: string; argHash: string }> {
  for (;;) {
    const n = await client.notif();
    if (n.method !== "event") continue;
    const item = n.params["item"] as Record<string, unknown>;
    if (item["turnId"] !== turnId) continue;
    if (item["type"] === "ask.opened") return { askId: item["askId"] as string, argHash: (item["argHash"] as string) ?? "" };
    if (item["type"] === "turn.ended") throw new Error(`turn ended before any ask opened: ${JSON.stringify(item)}`);
  }
}

describe("rejected approval answers are logged", () => {
  test("duplicate, wrong hash and stale id each append approval.rejected", async () => {
    const { root, stateDir } = scratch("lma-rej-log-");
    const provider = scripted((turn) =>
      turn === 0
        ? { proposals: [{ tool: "read_file", args: { path: ".vscode/settings.json" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
        : turn === 1
          ? { proposals: [{ tool: "write_file", args: { path: ".vscode/settings.json", content: "{}" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
          : { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: () => provider, pollMs: 25 });
    const client = attach(await dial(daemon.endpoint));
    await initialize(client);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "update config" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      const ask = await nextAsk(client, turnId);
      client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: "0".repeat(64), decision: "once" }, 5);
      expect(await client.reply()).toMatchObject({ result: { accepted: false } });
      client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "once" }, 6);
      expect(await client.reply()).toMatchObject({ result: { accepted: true } });
      client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "once" }, 7);
      expect(await client.reply()).toMatchObject({ result: { accepted: false, outcome: "already_answered" } });
      client.call("approvals.respond", { sessionId, askId: "ask_missing", argHash: ask.argHash, decision: "once" }, 8);
      expect(await client.reply()).toMatchObject({ result: { accepted: false, outcome: "stale" } });
      expect(eventsOf(db, "approval.answered")).toHaveLength(1);
      const rejected = eventsOf(db, "approval.rejected");
      expect(rejected).toHaveLength(3);
      const pairs = rejected.map((r) => `${String(r["askId"])}:${String(r["outcome"])}`).sort();
      expect(pairs).toEqual([`${ask.askId}:already_answered`, `${ask.askId}:stale`, "ask_missing:stale"].sort());
      for (const r of rejected) expect(r["provenance"]).toMatchObject({ channel: expect.any(String) });
    } finally {
      client.close();
      await daemon.close();
      db.close();
    }
  });

  test("an agent approving a human-only ask appends approval.rejected needs_human", async () => {
    const { root, stateDir } = scratch("lma-rej-human-");
    const kp = generateKeyPair();
    const db = openLog(":memory:");
    const { store } = ClientStore.load(stateDir, db);
    const rec = store.pair(db, { name: "agent", kind: "agent", scopes: ["read", "operate", "approve"], publicKey: kp.publicKey });
    const daemon = await startDaemon({ catalog: defaultCatalog(),
      stateDir,
      db,
      providerFactory: () => scripted([]),
      pollMs: 25,
      requireAuth: true,
      keyBackend: fileKeyBackend(join(stateDir, "keys")),
    });
    const rpc = attach(await dial(daemon.endpoint));
    try {
      const hostPub = readFileSync(join(stateDir, "host.pub"), "utf8").trim();
      const nonce = newNonce();
      rpc.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name: "agent", version: "0", kind: "agent" }, capabilities: [], nonce }, 1);
      const challenge = ((await rpc.reply())["result"] as { challenge: string }).challenge;
      const proof = clientProofPayload({ challenge, clientNonce: nonce, hostFingerprint: fingerprint(hostPub), clientId: rec.clientId });
      rpc.call("authenticate", { clientId: rec.clientId, signature: sign(kp.privateKey, proof) }, 2);
      expect(await rpc.reply()).toHaveProperty("result");
      const sessionId = await createSession(rpc, 10, root, "build");
      rpc.call("files.write", { sessionId, path: ".github/workflows/ci.yml", content: "jobs: {}\n" }, 12);
      const askId = ((await rpc.reply())["error"] as { data?: { askId?: string } } | undefined)?.data?.askId;
      expect(typeof askId).toBe("string");
      const hash = argHash("write_file", { path: ".github/workflows/ci.yml", content: "jobs: {}\n" });
      rpc.call("approvals.respond", { sessionId, askId, argHash: hash, decision: "once" }, 13);
      expect(await rpc.reply()).toHaveProperty("error");
      const rejected = eventsOf(db, "approval.rejected");
      expect(rejected).toHaveLength(1);
      expect(rejected[0]).toMatchObject({ askId, outcome: "needs_human", provenance: { kind: "agent", human: false } });
      expect(eventsOf(db, "approval.answered")).toHaveLength(0);
    } finally {
      rpc.close();
      await daemon.close();
      db.close();
    }
  });
});
