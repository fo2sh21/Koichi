import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { createDispatcher } from "../src/daemon/dispatch.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { openSkillSet } from "../src/runtime/skills-home.ts";
import { SkillCheckStore } from "../src/skills/check-store.ts";
import { SkillSettingsStore } from "../src/skills/settings-store.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const roots: string[] = [];
const savedHome = process.env.KOICHI_SKILLS_HOME;
const NOW = "2026-01-01T00:00:00.000Z";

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

async function caught(p: Promise<unknown>): Promise<Error | null> {
  try {
    await p;
    return null;
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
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

function writeSkill(home: string, name: string, body: string, extraMeta = ""): void {
  const dir = join(home, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: Skill ${name}\n${extraMeta}---\n${body}\n`,
    "utf8",
  );
}

function transcriptHas(db: ReturnType<typeof openLog>, runId: string, text: string): boolean {
  return projectedTranscript(db, runId).some((row) => {
    const item = loadTranscriptItem(db, row.blob_ref);
    return item.kind === "tool_result" && item.content.includes(text);
  });
}

function setup(): { stateDir: string; home: string; project: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lane-t-lift-")));
  roots.push(base);
  const stateDir = join(base, "state");
  const home = join(base, "home");
  const project = join(base, "project");
  for (const dir of [stateDir, home, project]) mkdirSync(dir, { recursive: true });
  process.env.KOICHI_SKILLS_HOME = home;
  return { stateDir, home, project };
}

type Factory = () => ReturnType<typeof createStubProvider>;

function start(env: { stateDir: string; home: string; project: string }, providerFactory?: Factory): { db: ReturnType<typeof openLog>; sessions: SessionStore; dispatcher: ReturnType<typeof createDispatcher> } {
  const db = openLog(":memory:");
  const sessions = new SessionStore(db);
  const fanout = new Fanout({ db, sessions });
  const dispatcher = createDispatcher({
    sessions,
    fanout,
    daemonVersion: "test",
    capabilities: [],
    db,
    stateDir: env.stateDir,
    catalog: defaultCatalog(),
    ...(providerFactory ? { providerFactory } : {}),
  });
  return { db, sessions, dispatcher };
}

async function createSession(dispatcher: ReturnType<typeof createDispatcher>, project: string): Promise<string> {
  const created = (await dispatcher.handle("sessions.create", { projectRoot: project, mode: "build" }, human())) as {
    session: { sessionId: string };
  };
  return created.session.sessionId;
}

describe("/name keeps a lifted refusal only when the turn starts", () => {
  test("a synchronous start failure leaves a pair-loser unchanged, and a later start delivers its text", async () => {
    const env = setup();
    writeSkill(env.home, "win-skill", "WIN_BODY");
    writeSkill(env.home, "lose-skill", "LOSE_BODY");
    const catalog = defaultCatalog();
    const probe = openSkillSet({ stateDir: env.stateDir, projectRoot: env.project, attended: true, toolNames: new Set(catalog.base.tools.keys()) });
    const win = probe.skill("win-skill")!;
    const lose = probe.skill("lose-skill")!;
    new SkillCheckStore(env.stateDir).savePair({ a: win.hash, b: lose.hash, sameJob: true, contradict: false, why: "same job", model: "m", at: NOW });
    new SkillSettingsStore(env.stateDir).choose(
      { layer: "user", name: win.name, hash: win.hash },
      { layer: "user", name: lose.name, hash: lose.hash },
      { layer: "user", name: win.name, hash: win.hash },
      { clientId: "h1", name: "owner", kind: "human", scopes: ["read", "operate", "approve", "admin"] },
    );
    probe.close();

    let attempts = 0;
    const { db, sessions, dispatcher } = start(env, () => {
      attempts++;
      if (attempts === 1) throw new Error("broken start");
      return createStubProvider(() => stubTurn({ text: "ok" }));
    });
    try {
      const sessionId = await createSession(dispatcher, env.project);
      const err = await caught(dispatcher.handle("prompt", { sessionId, text: "/lose-skill go" }, human()));
      expect(err?.message ?? "").toContain("broken start");
      const rec = sessions.get(sessionId)!;
      expect(rec.turn).toBeNull();
      expect(rec.skills?.status("lose-skill")?.state).toBe("pair-loser");
      expect(rec.skills?.status("lose-skill")?.lifted).toBe(false);
      expect(readRun(db, sessionId).filter((e) => e.kind === "session.turn_started")).toHaveLength(0);
      expect(readRun(db, sessionId).filter((e) => e.kind === "skill.opened")).toHaveLength(0);

      const started = (await dispatcher.handle("prompt", { sessionId, text: "/lose-skill go" }, human())) as {
        disposition: string;
        turnId: string;
      };
      expect(started.disposition).toBe("started");
      await waitTurnEnd(sessions, sessionId);
      expect(rec.skills?.status("lose-skill")?.lifted).toBe(true);
      expect(transcriptHas(db, started.turnId, "LOSE_BODY")).toBe(true);
      const opened = readRun(db, started.turnId).filter((e) => e.kind === "skill.opened");
      expect(opened).toHaveLength(1);
      expect(JSON.parse(opened[0]!.payload)).toMatchObject({ name: "lose-skill", who: "user", args: "go" });
    } finally {
      await dispatcher.close();
      db.close();
    }
  });

  test("a manual skill call starts, lifts, and delivers its body in the same turn", async () => {
    const env = setup();
    writeSkill(env.home, "manual-skill", "MANUAL_BODY", "disable-model-invocation: true\n");
    const { db, sessions, dispatcher } = start(env, () => createStubProvider(() => stubTurn({ text: "ok" })));
    try {
      const sessionId = await createSession(dispatcher, env.project);
      const started = (await dispatcher.handle("prompt", { sessionId, text: "/manual-skill go" }, human())) as {
        disposition: string;
        turnId: string;
      };
      expect(started.disposition).toBe("started");
      await waitTurnEnd(sessions, sessionId);
      expect(sessions.get(sessionId)!.skills?.status("manual-skill")?.lifted).toBe(true);
      expect(transcriptHas(db, started.turnId, "MANUAL_BODY")).toBe(true);
    } finally {
      await dispatcher.close();
      db.close();
    }
  });

  test("a pair-conflict skill with no skill tool yet is still delivered and lifted", async () => {
    const env = setup();
    writeSkill(env.home, "conf-a", "CONF_A_BODY");
    writeSkill(env.home, "conf-b", "CONF_B_BODY");
    const catalog = defaultCatalog();
    const probe = openSkillSet({ stateDir: env.stateDir, projectRoot: env.project, attended: true, toolNames: new Set(catalog.base.tools.keys()) });
    const a = probe.skill("conf-a")!;
    const b = probe.skill("conf-b")!;
    probe.close();
    new SkillCheckStore(env.stateDir).savePair({ a: a.hash, b: b.hash, sameJob: true, contradict: false, why: "same job", model: "m", at: NOW });
    const afterPair = openSkillSet({ stateDir: env.stateDir, projectRoot: env.project, attended: true, toolNames: new Set(catalog.base.tools.keys()) });
    expect(afterPair.status("conf-a")?.state).toBe("pair-conflict");
    expect(afterPair.hasSkillTool()).toBe(false);
    afterPair.close();

    const { db, sessions, dispatcher } = start(env, () => createStubProvider(() => stubTurn({ text: "ok" })));
    try {
      const sessionId = await createSession(dispatcher, env.project);
      const started = (await dispatcher.handle("prompt", { sessionId, text: "/conf-a go" }, human())) as {
        disposition: string;
        turnId: string;
      };
      expect(started.disposition).toBe("started");
      await waitTurnEnd(sessions, sessionId);
      expect(sessions.get(sessionId)!.skills?.status("conf-a")?.lifted).toBe(true);
      expect(transcriptHas(db, started.turnId, "CONF_A_BODY")).toBe(true);
      expect(readRun(db, started.turnId).some((e) => e.kind === "skill.opened" && JSON.parse(e.payload).name === "conf-a")).toBe(true);
    } finally {
      await dispatcher.close();
      db.close();
    }
  });
});
