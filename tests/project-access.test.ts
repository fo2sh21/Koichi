import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientRpcError, connectLocal, type DaemonClient } from "../src/client/index.ts";
import type { SqlDb as Database } from "../src/core/sqlite.ts";
import { openLog } from "../src/core/event-log.ts";
import { fingerprint, generateKeyPair } from "../src/daemon/auth/handshake.ts";
import type { Credential } from "../src/daemon/auth/credential.ts";
import { isInsideProjects } from "../src/daemon/project-access.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { scripted } from "./scripted-provider.ts";

const INFO = { name: "proj-access", version: "0.0.0", kind: "human" as const };
const SCOPES = ["read", "operate", "approve", "admin"] as const;

const dirs: string[] = [];
let daemon: Daemon | null = null;
let db: Database | null = null;
const clients: DaemonClient[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) {
    try {
      await c.close();
    } catch {}
  }
  if (daemon) await daemon.close();
  daemon = null;
  if (db) db.close();
  db = null;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Harness {
  rootA: string;
  rootB: string;
  local: DaemonClient;
  restricted: DaemonClient;
}

async function boot(): Promise<Harness> {
  const base = mkdtempSync(join(tmpdir(), "lma-proj-access-"));
  dirs.push(base);
  const rootA = join(base, "proj-a");
  const rootB = join(base, "proj-b");
  const stateDir = join(base, "state");
  mkdirSync(rootA, { recursive: true });
  mkdirSync(rootB, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const provider = scripted(() => ({ finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 }));
  db = openLog(":memory:");
  daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: () => provider });
  const local = await connectLocal({ stateDir }, INFO);
  clients.push(local);
  const kp = generateKeyPair();
  const rec = daemon.clients!.pair(db, {
    name: "restricted",
    kind: "human",
    scopes: [...SCOPES],
    projects: [rootA],
    publicKey: kp.publicKey,
  });
  const credential: Credential = {
    daemonId: readFileSync(join(stateDir, "daemon-id"), "utf8").trim(),
    clientId: rec.clientId,
    privateKey: kp.privateKey,
    hostFingerprint: fingerprint(readFileSync(join(stateDir, "host.pub"), "utf8").trim()),
  };
  const restricted = await connectLocal({ stateDir, credential }, INFO);
  clients.push(restricted);
  expect(restricted.auth?.projects).toEqual([rootA]);
  return { rootA, rootB, local, restricted };
}

async function fails(client: DaemonClient, method: string, params: unknown): Promise<{ code: number; message: string }> {
  try {
    await client.request(method, params);
  } catch (e) {
    expect(e).toBeInstanceOf(ClientRpcError);
    return { code: (e as ClientRpcError).code, message: (e as ClientRpcError).message };
  }
  throw new Error(`expected ${method} to fail`);
}

function watchTurns(client: DaemonClient): (turnId: string) => Promise<void> {
  const waiters = new Map<string, Array<() => void>>();
  void (async () => {
    for await (const n of client.notifications()) {
      if (n.method !== "event") continue;
      const item = (n.params as Record<string, unknown>)["item"] as Record<string, unknown>;
      if (item["type"] !== "turn.ended" || typeof item["turnId"] !== "string") continue;
      const list = waiters.get(item["turnId"]);
      if (!list) continue;
      waiters.delete(item["turnId"]);
      for (const resolve of list) resolve();
    }
  })();
  return (turnId: string) =>
    new Promise<void>((resolve) => {
      const list = waiters.get(turnId) ?? [];
      list.push(resolve);
      waiters.set(turnId, list);
    });
}

async function runTurn(
  client: DaemonClient,
  waitTurn: (turnId: string) => Promise<void>,
  sessionId: string,
  text: string,
): Promise<void> {
  await client.request("sessions.subscribe", { sessionId });
  const started = await client.request<{ turnId: string }>("prompt", { sessionId, text });
  await waitTurn(started.turnId);
}

describe("isInsideProjects", () => {
  test("equal, nested, sibling-prefix, dot segments", () => {
    const base = mkdtempSync(join(tmpdir(), "lma-inside-"));
    dirs.push(base);
    const root = join(base, "proj");
    expect(isInsideProjects(root, [root])).toBe(true);
    expect(isInsideProjects(join(root, "sub", "dir"), [root])).toBe(true);
    expect(isInsideProjects(root, [join(root, "sub")])).toBe(false);
    expect(isInsideProjects(`${root}-sibling`, [root])).toBe(false);
    expect(isInsideProjects(join(root, "sub", "..", "other"), [root])).toBe(true);
    expect(isInsideProjects(join(root, "..", "elsewhere"), [root])).toBe(false);
    expect(isInsideProjects(root, [])).toBe(false);
    expect(isInsideProjects(join(root, "sub"), [join(base, "other"), root])).toBe(true);
  });

  test("parent of a project is outside it", () => {
    const base = mkdtempSync(join(tmpdir(), "lma-inside-"));
    dirs.push(base);
    const root = join(base, "proj");
    expect(isInsideProjects(base, [root])).toBe(false);
  });

  test("case-insensitive match on Windows", () => {
    if (process.platform !== "win32") return;
    const base = mkdtempSync(join(tmpdir(), "lma-inside-"));
    dirs.push(base);
    const root = join(base, "proj");
    expect(isInsideProjects(root.toUpperCase(), [root.toLowerCase()])).toBe(true);
  });
});

describe("project access", () => {
  test("restricted create is allowed in rootA and forbidden in rootB", async () => {
    const { rootA, rootB, restricted } = await boot();
    const err = await fails(restricted, "sessions.create", { projectRoot: rootB, mode: "build" });
    expect(err.code).toBe(ERROR_CODES.forbidden_scope);
    expect(err.message).toContain(rootB);
    const created = await restricted.request<{ session: { projectRoot: string } }>("sessions.create", {
      projectRoot: rootA,
      mode: "build",
    });
    expect(created.session.projectRoot).toBe(rootA);
  });

  test("cross-project sessionId access looks like an unknown session", async () => {
    const { rootB, local, restricted } = await boot();
    const created = await local.request<{ session: { sessionId: string } }>("sessions.create", {
      projectRoot: rootB,
      mode: "build",
    });
    const hidden = created.session.sessionId;
    const unknown = `deadbeef${Date.now().toString(16)}`;
    const probe = await fails(local, "sessions.get", { sessionId: unknown });
    expect(probe.code).toBe(ERROR_CODES.not_found);
    for (const [method, params] of [
      ["sessions.get", { sessionId: hidden }],
      ["sessions.subscribe", { sessionId: hidden }],
      ["prompt", { sessionId: hidden, text: "hello" }],
      ["sessions.delete", { sessionId: hidden }],
    ] as const) {
      const err = await fails(restricted, method, params);
      expect(err.code).toBe(ERROR_CODES.not_found);
      expect(err.message).toBe(`unknown session: ${hidden}`);
    }
    expect(probe.message).toBe(`unknown session: ${unknown}`);
  });

  test("list and search hide rootB sessions", async () => {
    const { rootA, rootB, local, restricted } = await boot();
    const idA = (
      await local.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot: rootA, mode: "build" })
    ).session.sessionId;
    const idB = (
      await local.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot: rootB, mode: "build" })
    ).session.sessionId;
    const waitTurn = watchTurns(local);
    await runTurn(local, waitTurn, idA, "alpha-marker turn one");
    await runTurn(local, waitTurn, idB, "beta-marker turn one");
    const listed = await restricted.request<{ sessions: { sessionId: string }[] }>("sessions.list", {});
    expect(listed.sessions.map((s) => s.sessionId)).toEqual([idA]);
    const alpha = await restricted.request<{ hits: { sessionId: string }[] }>("sessions.search", { query: "alpha-marker" });
    expect(alpha.hits.map((h) => h.sessionId)).toEqual([idA]);
    const beta = await restricted.request<{ hits: unknown[] }>("sessions.search", { query: "beta-marker" });
    expect(beta.hits).toEqual([]);
    const localBeta = await local.request<{ hits: { sessionId: string }[] }>("sessions.search", { query: "beta-marker" });
    expect(localBeta.hits.map((h) => h.sessionId)).toEqual([idB]);
    const localList = await local.request<{ sessions: { sessionId: string }[] }>("sessions.list", {});
    expect(new Set(localList.sessions.map((s) => s.sessionId))).toEqual(new Set([idA, idB]));
  });

  test("paged list walks every allowed session exactly once", async () => {
    const { rootA, rootB, local, restricted } = await boot();
    const wanted: string[] = [];
    for (let i = 0; i < 5; i++) {
      const created = await local.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot: i % 2 === 0 ? rootA : rootB,
        mode: "build",
      });
      if (i % 2 === 0) wanted.push(created.session.sessionId);
    }
    const seen: string[] = [];
    let before: string | undefined;
    for (;;) {
      const page = await restricted.request<{ sessions: { sessionId: string }[]; next?: string }>("sessions.list", {
        ...(before !== undefined ? { before, limit: 2 } : { limit: 2 }),
      });
      for (const s of page.sessions) {
        const rec = await local.request<{ session: { projectRoot: string } }>("sessions.get", { sessionId: s.sessionId });
        expect(rec.session.projectRoot).toBe(rootA);
        seen.push(s.sessionId);
      }
      if (page.next === undefined) break;
      before = page.next;
    }
    expect(seen.sort()).toEqual(wanted.sort());
  });
});
