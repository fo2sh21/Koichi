import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSessionExport } from "../src/daemon/sessions/export.ts";
import { trustFolder } from "../src/config/folder-trust.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { createDispatcher, type Dispatcher } from "../src/daemon/dispatch.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { OutsideApprovals, outsideApprovalsPath } from "../src/outside/approvals.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { skillOutsideItemsForProject } from "../src/runtime/skills-home.ts";
import { findSkills } from "../src/skills/find.ts";
import { SkillCheckStore } from "../src/skills/check-store.ts";
import { createToolCatalog } from "../src/tools/catalog.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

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

function humanAdmin(): ConnectionContext {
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

async function waitForPause(sessions: SessionStore, sessionId: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const rec = sessions.get(sessionId);
    if (rec?.turn?.phase === "waiting" && rec.turn.pendingAsk) return rec.turn.pendingAsk;
    if (!rec?.turn) break;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("turn did not pause");
}

async function waitForTurnEnd(sessions: SessionStore, sessionId: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!sessions.get(sessionId)?.turn) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("turn did not end");
}

async function scriptedSkillProject(name: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lane-l-approval-")));
  roots.push(base);
  const root = join(base, "project");
  const stateDir = join(base, "state");
  const home = join(base, "home");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  trustFolder(stateDir, root);
  const dir = join(root, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: script skill\n---\nbody\n`, "utf8");
  writeFileSync(join(dir, "run.sh"), "echo hello\n", "utf8");
  const found = findSkills({ home, projectRoot: root, projectTrusted: true });
  const skill = found.skills.find((s) => s.name === name)!;
  new SkillCheckStore(stateDir).saveCheck({
    hash: skill.hash,
    outcome: "clean",
    findings: [],
    model: "fake",
    at: new Date().toISOString(),
  });
  process.env.KOICHI_SKILLS_HOME = home;

  const db = openLog(":memory:");
  const sessions = new SessionStore(db);
  const catalog = createToolCatalog(createRegistry([readFileTool, writeFileTool, runCmdTool]));
  const dispatcher: Dispatcher = createDispatcher({
    sessions,
    fanout: new Fanout({ db, sessions }),
    daemonVersion: "test",
    capabilities: [],
    db,
    stateDir,
    catalog,
    outsideItems: (p) => skillOutsideItemsForProject(stateDir, p, { KOICHI_SKILLS_HOME: home }),
    providerFactory: () =>
      createStubProvider([
        stubTurn({ calls: [{ id: "tc1", name: "skill", args: { name } }] }),
        stubTurn({ text: "done" }),
      ]),
  });
  return {
    root,
    stateDir,
    db,
    sessions,
    catalog,
    dispatcher,
    async close() {
      await dispatcher.close();
      db.close();
    },
  };
}

describe("outside item answers that try to last for the session", () => {
  test("session and session_grant are refused without approving, and a later once still works", async () => {
    const f = await scriptedSkillProject("script-s");
    try {
      const human = humanAdmin();
      const created = (await f.dispatcher.handle("sessions.create", { projectRoot: f.root, mode: "build" }, human)) as {
        session: { sessionId: string };
      };
      const sessionId = created.session.sessionId;
      await f.dispatcher.handle("prompt", { sessionId, text: "use script-s" }, human);
      const ask = await waitForPause(f.sessions, sessionId);
      expect(ask.outsideItem).toMatchObject({ kind: "skill", name: "script-s" });
      const runId = f.sessions.get(sessionId)!.turn!.runId;
      const shown = buildSessionExport(f.db, sessionId, "jsonl", f.catalog.base)
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((item) => item["type"] === "ask.opened");
      expect(shown).toMatchObject({ grantable: false, sessionAllowable: false });
      const approvals = new OutsideApprovals(f.stateDir);
      expect(approvals.list()).toEqual([]);

      for (const decision of ["session", "session_grant"] as const) {
        const err = await caught(
          f.dispatcher.handle("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision }, human),
        );
        expect(err?.code).toBe(ERROR_CODES.invalid_state);
        expect(err?.message).toContain("always asks");

        const rec = f.sessions.get(sessionId)!;
        expect(rec.sessionAllows.size).toBe(0);
        expect(rec.answeredAsks.has(ask.askId)).toBe(false);
        expect(rec.turn?.phase).toBe("waiting");
        expect(rec.turn?.pendingAsk?.askId).toBe(ask.askId);
        expect(approvals.list()).toEqual([]);
        expect(existsSync(outsideApprovalsPath(f.stateDir))).toBe(false);
        const rejected = readRun(f.db, runId)
          .filter((e) => e.kind === "approval.rejected")
          .map((e) => JSON.parse(e.payload) as { askId?: string; outcome?: string });
        expect(rejected.at(-1)).toMatchObject({ askId: ask.askId, outcome: "unsupported_decision" });
      }

      const yes = await f.dispatcher.handle(
        "approvals.respond",
        { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "once" },
        human,
      );
      expect(yes).toEqual({ accepted: true });
      await waitForTurnEnd(f.sessions, sessionId);
      expect(approvals.list()).toHaveLength(1);
      expect(approvals.list()[0]).toMatchObject({ kind: "skill", name: "script-s" });
      expect(
        readRun(f.db, runId).some((e) => e.kind === "skill.opened" && (JSON.parse(e.payload) as { name?: string }).name === "script-s"),
      ).toBe(true);
    } finally {
      await f.close();
    }
  });
});
