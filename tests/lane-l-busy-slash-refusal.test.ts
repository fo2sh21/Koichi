import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustFolder } from "../src/config/folder-trust.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { createDispatcher } from "../src/daemon/dispatch.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const roots: string[] = [];
const savedHome = process.env.KOICHI_SKILLS_HOME;

afterEach(() => {
  if (savedHome === undefined) delete process.env.KOICHI_SKILLS_HOME;
  else process.env.KOICHI_SKILLS_HOME = savedHome;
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

async function caught(p: Promise<unknown>): Promise<{ code?: unknown; message: string } | null> {
  try {
    await p;
    return null;
  } catch (e) {
    return {
      ...(typeof e === "object" && e !== null && "code" in e ? { code: (e as { code: unknown }).code } : {}),
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

async function waitTurnEnd(sessions: SessionStore, sessionId: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!sessions.get(sessionId)?.turn) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("turn did not end");
}

describe("/name on a busy session", () => {
  test("refuses before lifting a refusal or recording an open, and still works once not busy", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lane-l-busy-")));
    roots.push(base);
    const stateDir = join(base, "state");
    const home = join(base, "home");
    const project = join(base, "project");
    for (const dir of [stateDir, home, project]) mkdirSync(dir, { recursive: true });
    trustFolder(stateDir, project);
    process.env.KOICHI_SKILLS_HOME = home;
    const skillDir = join(home, ".agents", "skills", "manual-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: manual-skill\ndescription: Manual only\ndisable-model-invocation: true\n---\nMANUAL_BODY\n",
      "utf8",
    );

    const db = openLog(":memory:");
    const sessions = new SessionStore(db);
    const dispatcher = createDispatcher({
      sessions,
      fanout: new Fanout({ db, sessions }),
      daemonVersion: "test",
      capabilities: [],
      db,
      stateDir,
      catalog: defaultCatalog(),
      providerFactory: () => createStubProvider([stubTurn({ text: "ok" }), stubTurn({ text: "ok" }), stubTurn({ text: "ok" })]),
    });
    try {
      const ctx = human();
      const created = (await dispatcher.handle("sessions.create", { projectRoot: project, mode: "build" }, ctx)) as {
        session: { sessionId: string };
      };
      const sessionId = created.session.sessionId;
      await dispatcher.handle("prompt", { sessionId, text: "hello" }, ctx);
      await waitTurnEnd(sessions, sessionId);

      const rec = sessions.get(sessionId)!;
      expect(rec.skills?.status("manual-skill")?.lifted).toBe(false);
      rec.busy = true;
      const err = await caught(dispatcher.handle("prompt", { sessionId, text: "/manual-skill go" }, ctx));
      expect(err?.code).toBe(ERROR_CODES.invalid_state);
      expect(err?.message).toContain("restoring files");
      expect(rec.skills?.status("manual-skill")?.lifted).toBe(false);
      expect(rec.turn).toBeNull();
      expect(readRun(db, sessionId).filter((e) => e.kind === "skill.opened")).toHaveLength(0);
      expect(readRun(db, sessionId).filter((e) => e.kind === "session.turn_started")).toHaveLength(1);

      rec.busy = false;
      const started = (await dispatcher.handle("prompt", { sessionId, text: "/manual-skill go" }, ctx)) as {
        disposition: string;
        turnId: string;
      };
      expect(started.disposition).toBe("started");
      await waitTurnEnd(sessions, sessionId);
      const opened = readRun(db, started.turnId).filter(
        (e) => e.kind === "skill.opened" && (JSON.parse(e.payload) as { name?: string }).name === "manual-skill",
      );
      expect(opened).toHaveLength(1);
    } finally {
      await dispatcher.close();
      db.close();
    }
  });
});
