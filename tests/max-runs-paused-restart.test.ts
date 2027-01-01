import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectLocal, type DaemonClient } from "../src/client/index.ts";
import { fingerprint, generateKeyPair } from "../src/daemon/auth/handshake.ts";
import type { Credential } from "../src/daemon/auth/credential.ts";
import { activeTurnCount } from "../src/daemon/run-limit.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { scripted } from "./scripted-provider.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import type { Provider } from "../src/providers/types.ts";

const roots: string[] = [];
const savedKeyDir = process.env.KOICHI_KEY_DIR;
const savedUserConfig = process.env.KOICHI_USER_CONFIG;
const open: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of open.splice(0).reverse()) await close();
});

afterAll(() => {
  if (savedKeyDir === undefined) delete process.env.KOICHI_KEY_DIR;
  else process.env.KOICHI_KEY_DIR = savedKeyDir;
  if (savedUserConfig === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = savedUserConfig;
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const INFO = { name: "test", version: "0", kind: "human" } as const;
const ALL = ["read", "operate", "approve", "admin"] as const;

async function waitUntil(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function rpcError(p: Promise<unknown>): Promise<{ code?: unknown; message: string }> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  if (err === null) throw new Error("expected an error");
  return { code: (err as { code?: unknown }).code, message: err instanceof Error ? err.message : String(err) };
}

async function startWithRetry(opts: Parameters<typeof startDaemon>[0]): Promise<Daemon> {
  for (let i = 0; ; i++) {
    try {
      return await startDaemon(opts);
    } catch (e) {
      if (i >= 40) throw e;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

describe("paused turn ownership across restart", () => {
  test("a recovered paused turn counts toward maxRuns until answered and finished", async () => {
    const base = mkdtempSync(join(tmpdir(), "max-runs-paused-restart-"));
    roots.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    const dbPath = join(base, "harness.db");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    process.env.KOICHI_KEY_DIR = join(base, "keys");
    process.env.KOICHI_USER_CONFIG = join(base, "no-config.json");
    const provider: Provider = scripted((turn) =>
      turn === 0
        ? {
            proposals: [{ tool: "ask_user", args: { question: "Pause?", options: ["yes", "no"] } }],
            stopReason: "continue" as const,
            tokensIn: 1,
            tokensOut: 1,
          }
        : { finalAnswer: "ok", stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 },
    );
    const providerFactory = () => provider;
    let daemon = await startWithRetry({ catalog: defaultCatalog(), stateDir, dbPath, providerFactory, pollMs: 10 });
    const admin = await connectLocal({ stateDir }, INFO);
    const host = admin.hello["host"] as { daemonId: string; publicKey: string };
    const keys = generateKeyPair();
    const added = await admin.request<{ client: { clientId: string } }>("clients.add", {
      name: "prog",
      kind: "agent",
      scopes: [...ALL],
      publicKey: keys.publicKey,
      actsAsUser: true,
      maxRuns: 1,
    });
    const clientId = added.client.clientId;
    const credential: Credential = { daemonId: host.daemonId, clientId, privateKey: keys.privateKey, hostFingerprint: fingerprint(host.publicKey) };
    const connectProgram = () => connectLocal({ stateDir, credential }, { name: "prog-app", version: "0", kind: "agent" });
    let prog: DaemonClient = await connectProgram();
    const closeAll = async (): Promise<void> => {
      await prog.close().catch(() => undefined);
      await admin.close().catch(() => undefined);
      await daemon.close().catch(() => undefined);
    };
    open.push(closeAll);
    const s1 = (await prog.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot: root, mode: "build" })).session.sessionId;
    const s2 = (await prog.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot: root, mode: "build" })).session.sessionId;
    await prog.request("prompt", { sessionId: s1, text: "start" });
    await waitUntil("paused turn waiting", () => daemon.sessions.get(s1)?.turn?.phase === "waiting");
    expect(daemon.sessions.get(s1)?.turn?.clientId).toBe(clientId);
    expect(activeTurnCount(daemon.sessions, clientId)).toBe(1);

    await prog.close().catch(() => undefined);
    await admin.close().catch(() => undefined);
    await daemon.close().catch(() => undefined);
    daemon = await startWithRetry({ catalog: defaultCatalog(), stateDir, dbPath, providerFactory, pollMs: 10 });
    prog = await connectProgram();

    const recovered = daemon.sessions.get(s1)?.turn;
    expect(recovered?.phase).toBe("waiting");
    expect(recovered?.clientId).toBe(clientId);
    expect(activeTurnCount(daemon.sessions, clientId)).toBe(1);

    const refused = await rpcError(prog.request("prompt", { sessionId: s2, text: "second run" }));
    expect(refused.code).toBe(ERROR_CODES.rate_limited);
    expect(refused.message).toContain("prog");

    const askId = recovered?.pendingAsk?.askId;
    expect(typeof askId).toBe("string");
    const answered = await prog.request<{ accepted?: boolean }>("askUser.respond", { sessionId: s1, askId, answer: "yes" });
    expect(answered.accepted).toBe(true);
    await waitUntil("answered turn finished", () => daemon.sessions.get(s1)?.turn === null);
    expect(activeTurnCount(daemon.sessions, clientId)).toBe(0);

    const second = await prog.request<{ disposition: string }>("prompt", { sessionId: s2, text: "second run" });
    expect(second.disposition).toBe("started");
    await waitUntil("second turn finished", () => activeTurnCount(daemon.sessions, clientId) === 0);
  }, 40000);
});
