import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { createDispatcher } from "../src/daemon/dispatch.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { createToolCatalog } from "../src/tools/catalog.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { readFileTool } from "../src/tools/read_file.ts";

const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function human(): ConnectionContext {
  return {
    connectionId: "conn-human",
    channel: "pipe",
    client: { clientId: "person-1", name: "owner", kind: "human", scopes: ["read", "operate", "approve", "admin"], projects: [] },
    closed: false,
    bufferedBytes: () => 0,
    sendNotification: () => {},
    close: () => {},
  };
}

async function waitTurnEnd(sessions: SessionStore, sessionId: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!sessions.get(sessionId)?.turn) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("turn did not end");
}

async function forkOnce(attended: boolean | undefined): Promise<{ root: SessionRecordLike; fork: SessionRecordLike }> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lane-l-fork-")));
  roots.push(base);
  const root = join(base, "project");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  const sessions = new SessionStore(db);
  const dispatcher = createDispatcher({
    sessions,
    fanout: new Fanout({ db, sessions }),
    daemonVersion: "test",
    capabilities: [],
    db,
    stateDir,
    catalog: createToolCatalog(createRegistry([readFileTool])),
    providerFactory: () => createStubProvider([stubTurn({ text: "ok" }), stubTurn({ text: "ok" })]),
  });
  try {
    const ctx = human();
    const created = (await dispatcher.handle(
      "sessions.create",
      { projectRoot: root, mode: "build", ...(attended === undefined ? {} : { attended }) },
      ctx,
    )) as { session: { sessionId: string } };
    const sessionId = created.session.sessionId;
    await dispatcher.handle("prompt", { sessionId, text: "hello" }, ctx);
    await waitTurnEnd(sessions, sessionId);
    const ckpts = (await dispatcher.handle("rewind.list", { sessionId }, ctx)) as { checkpoints: Array<{ checkpointId: string }> };
    expect(ckpts.checkpoints.length).toBeGreaterThan(0);
    const forked = (await dispatcher.handle(
      "sessions.fork",
      { sessionId, checkpointId: ckpts.checkpoints[0]!.checkpointId, mode: "conversation" },
      ctx,
    )) as { session: { sessionId: string } };
    return {
      root: sessions.get(sessionId)!,
      fork: sessions.get(forked.session.sessionId)!,
    };
  } finally {
    await dispatcher.close();
    db.close();
  }
}

interface SessionRecordLike {
  attended?: boolean;
}

describe("sessions.fork keeps whether the session is attended", () => {
  test("an unattended session forks into an unattended session", async () => {
    const { root, fork } = await forkOnce(false);
    expect(root.attended).toBe(false);
    expect(fork.attended).toBe(false);
  });

  test("an attended session forks into an attended session", async () => {
    const { root, fork } = await forkOnce(undefined);
    expect(root.attended).toBe(true);
    expect(fork.attended).toBe(true);
  });
});
