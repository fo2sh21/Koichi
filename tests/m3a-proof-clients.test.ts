import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { ClientStore } from "../src/daemon/auth/client-store.ts";
import { clientProofPayload, fingerprint, generateKeyPair, newNonce, sign } from "../src/daemon/auth/handshake.ts";
import { fileKeyBackend } from "../src/daemon/auth/key-store.ts";
import { startDaemon } from "../src/daemon/server.ts";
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

function makeDirs(prefix: string): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

async function handshake(client: RpcClient, kind: string, clientId: string, privateKey: string, stateDir: string, idBase: number): Promise<void> {
  const daemonId = readFileSync(join(stateDir, "daemon-id"), "utf8").trim();
  const hostPub = readFileSync(join(stateDir, "host.pub"), "utf8").trim();
  const hostFingerprint = fingerprint(hostPub);
  const nonce = newNonce();
  client.call(
    "initialize",
    { protocolVersion: { min: 1, max: 1 }, client: { name: `m3a-${kind}`, version: "0", kind }, capabilities: [], nonce },
    idBase,
  );
  const hello = await client.reply();
  const challenge = (hello["result"] as { challenge: string }).challenge;
  client.call(
    "authenticate",
    {
      clientId,
      signature: sign(privateKey, clientProofPayload({ challenge, clientNonce: nonce, hostFingerprint, clientId })),
    },
    idBase + 1,
  );
  expect(await client.reply()).toMatchObject({ result: { clientId } });
}

type Item = Record<string, unknown>;

async function collectTurn(client: RpcClient, turnId: string): Promise<Item[]> {
  const items: Item[] = [];
  for (;;) {
    const n = await client.notif();
    if (n.method !== "event") continue;
    const item = n.params["item"] as Item;
    if (item["turnId"] !== turnId) continue;
    items.push(item);
    if (item["type"] === "turn.ended") return items;
  }
}

describe("m3a proof: two clients on one stream", () => {
  test("human and agent see the same stream; the agent answer closes the ask on both", async () => {
    const { root, stateDir } = makeDirs("lma-m3a-clients-");
    writeFileSync(join(root, "f.txt"), "file-bytes");
    const provider = scripted([
      {
        proposals: [{ tool: "run_cmd", args: { command: `node -e "require('fs').writeFileSync('two-client-marker.txt','done')"` } }],
        stopReason: "continue",
        tokensIn: 1,
        tokensOut: 1,
      },
      { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    const db = openLog(":memory:");
    const { store } = ClientStore.load(stateDir, db);
    const humanKp = generateKeyPair();
    const agentKp = generateKeyPair();
    const humanRec = store.pair(db, { name: "m3a-human", kind: "human", scopes: ["read", "operate", "approve", "admin"], publicKey: humanKp.publicKey });
    const agentRec = store.pair(db, { name: "m3a-agent", kind: "agent", scopes: ["read", "operate", "approve"], publicKey: agentKp.publicKey });
    const daemon = await startDaemon({
      stateDir,
      db,
      providerFactory: () => provider,
      pollMs: 25,
      requireAuth: true,
      keyBackend: fileKeyBackend(join(stateDir, "keys")),
    });
    const human = attach(await dial(daemon.endpoint));
    const agent = attach(await dial(daemon.endpoint));
    try {
      await handshake(human, "human", humanRec.clientId, humanKp.privateKey, stateDir, 1);
      await handshake(agent, "agent", agentRec.clientId, agentKp.privateKey, stateDir, 1);
      const sessionId = await createSession(human, 10, root, "build");
      human.call("sessions.subscribe", { sessionId }, 11);
      await human.reply();
      agent.call("sessions.subscribe", { sessionId }, 12);
      await agent.reply();
      human.call("prompt", { sessionId, text: "write it" }, 13);
      const turnId = ((await human.reply())["result"] as { turnId: string }).turnId;
      const agentCollect = (async (): Promise<Item[]> => {
        const items: Item[] = [];
        for (;;) {
          const n = await agent.notif();
          if (n.method !== "event") continue;
          const item = n.params["item"] as Item;
          if (item["turnId"] !== turnId) continue;
          items.push(item);
          if (item["type"] === "ask.opened") {
            agent.call("approvals.respond", { sessionId, askId: item["askId"], argHash: item["argHash"], decision: "once" }, 20);
            expect(await agent.reply()).toMatchObject({ result: { accepted: true } });
          }
          if (item["type"] === "turn.ended") return items;
        }
      })();
      const [humanItems, agentItems] = await Promise.all([collectTurn(human, turnId), agentCollect]);
      const humanTypes = humanItems.map((i) => i["type"]);
      expect(agentItems.map((i) => i["type"])).toEqual(humanTypes);
      const humanAsk = humanItems.find((i) => i["type"] === "ask.opened");
      const agentAsk = agentItems.find((i) => i["type"] === "ask.opened");
      expect(humanAsk?.["askId"]).toMatch(/^p\d+$/);
      expect(agentAsk?.["askId"]).toBe(humanAsk?.["askId"]);
      expect(humanItems.filter((i) => i["type"] === "turn.ended")).toHaveLength(1);
      expect(agentItems.filter((i) => i["type"] === "turn.ended")).toHaveLength(1);
      expect(agentItems.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(humanItems.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(readFileSync(join(root, "two-client-marker.txt"), "utf8")).toBe("done");
    } finally {
      human.close();
      agent.close();
      await daemon.close();
      db.close();
    }
  });

  test("GAP: the deny reason string never reaches the model; only a generic dropped-call notice does", async () => {
    const { root, stateDir } = makeDirs("lma-m3a-deny-");
    writeFileSync(join(root, "f.txt"), "file-bytes");
    const denyReason = `use-the-green-protocol-${Date.now()}`;
    const provider = scripted((turn) =>
      turn === 0
        ? {
            proposals: [{ tool: "run_cmd", args: { command: `node -e "require('fs').writeFileSync('deny-1.txt','done')"` } }],
            stopReason: "continue",
            tokensIn: 1,
            tokensOut: 1,
          }
        : turn === 1
          ? {
              proposals: [{ tool: "run_cmd", args: { command: `node -e "require('fs').writeFileSync('deny-2.txt','done')"` } }],
              stopReason: "continue",
              tokensIn: 1,
              tokensOut: 1,
            }
          : { finalAnswer: "skipped it", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const db = openLog(":memory:");
    const { store } = ClientStore.load(stateDir, db);
    const humanKp = generateKeyPair();
    const humanRec = store.pair(db, { name: "m3a-human", kind: "human", scopes: ["read", "operate", "approve", "admin"], publicKey: humanKp.publicKey });
    const daemon = await startDaemon({
      stateDir,
      db,
      providerFactory: () => provider,
      pollMs: 25,
      requireAuth: true,
      keyBackend: fileKeyBackend(join(stateDir, "keys")),
    });
    const client = attach(await dial(daemon.endpoint));
    try {
      await handshake(client, "human", humanRec.clientId, humanKp.privateKey, stateDir, 1);
      const sessionId = await createSession(client, 10, root, "build");
      client.call("sessions.subscribe", { sessionId }, 11);
      await client.reply();
      client.call("prompt", { sessionId, text: "write both" }, 12);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      let seen = 0;
      const items: Item[] = [];
      for (;;) {
        const n = await client.notif();
        if (n.method !== "event") continue;
        const item = n.params["item"] as Item;
        if (item["turnId"] !== turnId) continue;
        items.push(item);
        if (item["type"] === "ask.opened") {
          seen += 1;
          if (seen === 1) {
            client.call("approvals.respond", { sessionId, askId: item["askId"], argHash: item["argHash"], decision: "once" }, 13);
          } else {
            client.call("approvals.respond", { sessionId, askId: item["askId"], argHash: item["argHash"], decision: "deny", reason: denyReason }, 14);
          }
        }
        if (item["type"] === "turn.ended") break;
      }
      expect(await client.reply()).toMatchObject({ result: { accepted: true } });
      expect(await client.reply()).toMatchObject({ result: { accepted: true } });
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(readFileSync(join(root, "deny-1.txt"), "utf8")).toBe("done");
      const bodies = provider.requests.map((r) => JSON.stringify(r.body)).join("\n");
      expect(bodies).toContain("no result was recorded for this call (it was dropped, denied or interrupted)");
      expect(bodies).not.toContain(denyReason);
    } finally {
      client.close();
      await daemon.close();
      db.close();
    }
  });
});
