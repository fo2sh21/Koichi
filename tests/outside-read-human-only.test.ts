import { defaultCatalog } from "../src/tools/catalog.ts";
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
import { attach, createSession, dial } from "./daemon-rpc.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

describe("outside-root reads in a session", () => {
  test("an agent client cannot approve them", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-outside-human-"));
    dirs.push(base);
    const root = join(base, "proj");
    const ext = join(base, "ext");
    const stateDir = join(base, "state");
    for (const d of [root, ext, stateDir]) mkdirSync(d, { recursive: true });
    writeFileSync(join(ext, "notes.txt"), "outside");
    const kp = generateKeyPair();
    const db = openLog(":memory:");
    const { store } = ClientStore.load(stateDir, db);
    const rec = store.pair(db, { name: "agent", kind: "agent", scopes: ["read", "operate", "approve"], publicKey: kp.publicKey });
    const provider = scripted((turn) =>
      turn === 0
        ? { proposals: [{ tool: "read_file", args: { path: join(ext, "notes.txt") } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
        : { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: () => provider, pollMs: 25, requireAuth: true, keyBackend: fileKeyBackend(join(stateDir, "keys")) });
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
      rpc.call("sessions.subscribe", { sessionId }, 11);
      await rpc.reply();
      rpc.call("prompt", { sessionId, text: "read it" }, 12);
      const turnId = ((await rpc.reply())["result"] as { turnId: string }).turnId;
      let ask: { askId: string; argHash: string; kind: string } | undefined;
      while (!ask) {
        const n = await rpc.notif();
        if (n.method !== "event") continue;
        const item = n.params["item"] as Record<string, unknown>;
        if (item["turnId"] === turnId && item["type"] === "ask.opened") {
          ask = { askId: item["askId"] as string, argHash: item["argHash"] as string, kind: item["kind"] as string };
        }
      }
      expect(ask.kind).toBe("amendment");
      rpc.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "once" }, 13);
      expect(await rpc.reply()).toHaveProperty("error");
    } finally {
      rpc.close();
      await daemon.close();
      db.close();
    }
  });
});
