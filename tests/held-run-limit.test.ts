import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectLocal, type DaemonClient } from "../src/client/index.ts";
import { appendEvent, openLog } from "../src/core/event-log.ts";
import { fingerprint, generateKeyPair } from "../src/daemon/auth/handshake.ts";
import type { Credential } from "../src/daemon/auth/credential.ts";
import { activeTurnCount } from "../src/daemon/run-limit.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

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
const LONG = process.platform === "win32" ? 'powershell -NoProfile -Command "Start-Sleep -Seconds 3"' : 'sh -c "sleep 3"';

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

function holdProvider(prompts: Set<string>, emitted: Set<string>) {
  return () =>
    createStubProvider((req: CompiledRequest) => {
      const body = JSON.stringify(req.body ?? {});
      if (body.includes("You review one proposed tool call")) {
        return stubTurn({ text: JSON.stringify({ verdict: "hold", reason: "needs a person" }), usage: { inputTokens: 3, outputTokens: 2 } });
      }
      const prompt = [...prompts].find((text) => body.includes(text));
      if (prompt !== undefined && !emitted.has(prompt)) {
        emitted.add(prompt);
        return stubTurn({ calls: [{ id: "c1", name: "run_cmd", args: { command: LONG } }], usage: { inputTokens: 3, outputTokens: 2 } });
      }
      return stubTurn({ text: "done", usage: { inputTokens: 3, outputTokens: 2 } });
    });
}

async function setup() {
  const base = mkdtempSync(join(tmpdir(), "held-run-limit-"));
  roots.push(base);
  const root = join(base, "proj");
  const rootB = join(base, "projB");
  const stateDir = join(base, "state");
  for (const d of [root, rootB, stateDir]) mkdirSync(d, { recursive: true });
  process.env.KOICHI_KEY_DIR = join(base, "keys");
  process.env.KOICHI_USER_CONFIG = join(base, "no-config.json");
  const db = openLog(":memory:");
  const prompts = new Set<string>();
  const emitted = new Set<string>();
  let daemon: Daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: holdProvider(prompts, emitted), pollMs: 10 });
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
  const cleanup = async (): Promise<void> => {
    await prog.close().catch(() => undefined);
    await admin.close().catch(() => undefined);
    await daemon.close().catch(() => undefined);
    db.close();
    const deadline = Date.now() + 6000;
    for (;;) {
      try {
        rmSync(base, { recursive: true, force: true });
        return;
      } catch (e) {
        if (Date.now() > deadline) throw e;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  };
  open.push(cleanup);
  return {
    base,
    root,
    rootB,
    stateDir,
    db,
    prompts,
    clientId,
    credential,
    get daemon() {
      return daemon;
    },
    get prog() {
      return prog;
    },
    async restart(beforeStart?: () => void): Promise<void> {
      await prog.close().catch(() => undefined);
      await admin.close().catch(() => undefined);
      await daemon.close().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 50));
      beforeStart?.();
      const start = async (left: number): Promise<Daemon> =>
        startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: holdProvider(prompts, emitted), pollMs: 10 }).catch(async (e) => {
          if (left === 0) throw e;
          await new Promise((r) => setTimeout(r, 100));
          return start(left - 1);
        });
      daemon = await start(50);
      prog = await connectProgram();
    },
  };
}

async function sessionId(prog: DaemonClient, root: string): Promise<string> {
  return (await prog.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot: root, mode: "smart" })).session.sessionId;
}

async function heldItem(prog: DaemonClient, daemon: Daemon, sid: string, text: string, prompts: Set<string>): Promise<{ heldId: string; argHash: string }> {
  prompts.add(text);
  await prog.request("prompt", { sessionId: sid, text });
  await waitUntil("held item waiting", () => daemon.sessions.get(sid)?.turn === null);
  const list = (await prog.request<{ held: { heldId: string; argHash: string }[] }>("held.list", { sessionId: sid })).held;
  expect(list).toHaveLength(1);
  return list[0]!;
}

describe("held runs count toward a program's run limit", () => {
  test("an approved held run carries the answering client id and reaches the limit; answering itself is never refused", async () => {
    const env = await setup();
    const s1 = await sessionId(env.prog, env.root);
    const s2 = await sessionId(env.prog, env.rootB);
    const s3 = await sessionId(env.prog, env.root);

    const h1 = await heldItem(env.prog, env.daemon, s1, "run the slow hold one", env.prompts);
    const h3 = await heldItem(env.prog, env.daemon, s3, "run the slow hold two", env.prompts);
    const yes1 = await env.prog.request<{ results: { outcome: string }[] }>("held.respond", {
      sessionId: s1,
      answers: [{ heldId: h1.heldId, argHash: h1.argHash, decision: "yes" }],
    });
    expect(yes1.results[0]?.outcome).toBe("accepted");
    await waitUntil("held run active", () => env.daemon.sessions.get(s1)?.turn !== null);
    expect(env.daemon.sessions.get(s1)?.turn?.clientId).toBe(env.clientId);
    expect(activeTurnCount(env.daemon.sessions, env.clientId)).toBe(1);

    const refused = await rpcError(env.prog.request("prompt", { sessionId: s2, text: "second run" }));
    expect(refused.code).toBe(ERROR_CODES.rate_limited);
    expect(refused.message).toContain("prog");

    const yes3 = await env.prog.request<{ results: { outcome: string }[] }>("held.respond", {
      sessionId: s3,
      answers: [{ heldId: h3.heldId, argHash: h3.argHash, decision: "yes" }],
    });
    expect(yes3.results[0]?.outcome).toBe("accepted");

    await env.daemon.sessions.get(s1)?.turn?.controller.abort();
    await env.daemon.sessions.get(s3)?.turn?.controller.abort();
    await waitUntil("held runs stopped", () => env.daemon.sessions.get(s1)?.turn === null && env.daemon.sessions.get(s3)?.turn === null);
  }, 40000);

  test("a held run started on recovery after a restart carries the answering client id", async () => {
    const env = await setup();
    const s1 = await sessionId(env.prog, env.root);
    const s2 = await sessionId(env.prog, env.rootB);
    const h1 = await heldItem(env.prog, env.daemon, s1, "run the slow hold three", env.prompts);
    const heldId = Number(h1.heldId.slice(1));
    await env.restart(() => {
      appendEvent(
        env.db,
        s1,
        "held.answered",
        { heldId, decision: "yes", provenance: { clientId: env.clientId, kind: "agent", channel: "pipe", human: true, program: "prog" } },
        { actor: "user" },
      );
    });
    await waitUntil("recovered held run active", () => env.daemon.sessions.get(s1)?.turn !== null);
    expect(env.daemon.sessions.get(s1)?.turn?.clientId).toBe(env.clientId);
    expect(activeTurnCount(env.daemon.sessions, env.clientId)).toBe(1);
    const refused = await rpcError(env.prog.request("prompt", { sessionId: s2, text: "second run" }));
    expect(refused.code).toBe(ERROR_CODES.rate_limited);
    await env.daemon.sessions.get(s1)?.turn?.controller.abort();
    await waitUntil("held run stopped", () => env.daemon.sessions.get(s1)?.turn === null);
  }, 40000);
});
