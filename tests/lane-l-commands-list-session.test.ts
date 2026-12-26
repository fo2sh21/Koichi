import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustFolder } from "../src/config/folder-trust.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { createDispatcher, type Dispatcher } from "../src/daemon/dispatch.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { createToolCatalog, defaultCatalog } from "../src/tools/catalog.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";
import { runScriptTool } from "../src/tools/run_script.ts";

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

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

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

function writeSkill(base: string, name: string, frontExtra: string[] = [], body = "Do the thing."): void {
  const dir = join(base, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Skill ${name}\n${frontExtra.join("\n")}\n---\n${body}\n`, "utf8");
}

function needsToolSkill(home: string, name = "needs-rs", tool = "run_script"): void {
  writeSkill(home, name, ["metadata:", "  requires-tools:", `    - ${tool}`]);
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

interface Harness {
  base: string;
  state: string;
  home: string;
  projA: string;
  projB: string;
  db: ReturnType<typeof openLog>;
  sessions: SessionStore;
  dispatcher: Dispatcher;
  close(): Promise<void>;
}

async function setupHarness(catalog = defaultCatalog()): Promise<Harness> {
  const base = tempDir("lane-l-cmds-");
  const state = join(base, "state");
  const home = join(base, "home");
  const projA = join(base, "projA");
  const projB = join(base, "projB");
  for (const dir of [state, home, projA, projB]) mkdirSync(dir, { recursive: true });
  trustFolder(state, projA);
  trustFolder(state, projB);
  process.env.KOICHI_SKILLS_HOME = home;
  const db = openLog(":memory:");
  const sessions = new SessionStore(db);
  const turns = Array.from({ length: 6 }, () => stubTurn({ text: "done" }));
  const dispatcher = createDispatcher({
    sessions,
    fanout: new Fanout({ db, sessions }),
    daemonVersion: "test",
    capabilities: [],
    db,
    stateDir: state,
    catalog,
    providerFactory: () => createStubProvider(turns),
  });
  return {
    base,
    state,
    home,
    projA,
    projB,
    db,
    sessions,
    dispatcher,
    async close() {
      await dispatcher.close();
      db.close();
    },
  };
}

async function createSession(f: Harness, projectRoot: string, attended?: boolean): Promise<string> {
  const res = (await f.dispatcher.handle(
    "sessions.create",
    { projectRoot, mode: "build", ...(attended === undefined ? {} : { attended }) },
    human(),
  )) as { session: { sessionId: string } };
  return res.session.sessionId;
}

async function commandNames(f: Harness, params: { projectRoot?: string; sessionId?: string }): Promise<string[]> {
  const res = (await f.dispatcher.handle("commands.list", params, human())) as { commands: Array<{ name: string }> };
  return res.commands.map((c) => c.name);
}

describe("commands.list with a session", () => {
  test("refuses a session that is in another folder, with the same wording and code as skills.list", async () => {
    const f = await setupHarness();
    try {
      writeSkill(f.home, "plain-skill");
      const sessionId = await createSession(f, f.projA);
      for (const method of ["commands.list", "skills.list"] as const) {
        const err = await caught(f.dispatcher.handle(method, { projectRoot: f.projB, sessionId }, human()));
        expect(err?.code).toBe(ERROR_CODES.invalid_params);
        expect(err?.message).toBe(`session ${sessionId} is in another folder`);
      }
      const matching = await commandNames(f, { projectRoot: f.projA, sessionId });
      expect(matching).toContain("/compact");
      expect(matching).toContain("/plain-skill");
    } finally {
      await f.close();
    }
  });

  test("lists only what a session without run_script can run, and its /name call agrees", async () => {
    const f = await setupHarness();
    try {
      writeSkill(f.home, "plain-skill");
      needsToolSkill(f.home);
      const sessionId = await createSession(f, f.projA, false);

      for (const params of [{ sessionId }, { projectRoot: f.projA }]) {
        const names = await commandNames(f, params);
        expect(names).toContain("/plain-skill");
        expect(names).not.toContain("/needs-rs");
      }

      const err = await caught(f.dispatcher.handle("prompt", { sessionId, text: "/needs-rs hi" }, human()));
      expect(err?.code).toBe(ERROR_CODES.invalid_state);
      expect(err?.message).toContain("needs tool run_script");
      expect(readRun(f.db, sessionId).filter((e) => e.kind === "session.turn_started")).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

  test("lists a requires-tools skill when the session has that tool and lets /name run it", async () => {
    const withScript = createToolCatalog(createRegistry([...defaultRegistry().tools.values(), runScriptTool]));
    const f = await setupHarness(withScript);
    try {
      needsToolSkill(f.home);
      const sessionId = await createSession(f, f.projA);
      const names = await commandNames(f, { sessionId });
      expect(names).toContain("/needs-rs");

      const started = (await f.dispatcher.handle("prompt", { sessionId, text: "/needs-rs hi" }, human())) as {
        disposition: string;
        turnId: string;
      };
      expect(started.disposition).toBe("started");
      await waitTurnEnd(f.sessions, sessionId);
      expect(
        readRun(f.db, started.turnId).some(
          (e) => e.kind === "skill.opened" && (JSON.parse(e.payload) as { name?: string }).name === "needs-rs",
        ),
      ).toBe(true);
    } finally {
      await f.close();
    }
  });
});
