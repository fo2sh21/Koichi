import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { appendEvent, openLog } from "../src/core/event-log.ts";
import { createDispatcher } from "../src/daemon/dispatch.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { heldNeedsHuman } from "../src/daemon/sessions/held-log.ts";
import { isHumanOnlyAsk, mayAnswerRunCmdAmendment } from "../src/daemon/sessions/provenance.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { scripted } from "./scripted-provider.ts";

setDefaultTimeout(40_000);

const dirs: string[] = [];
const prevEnv = {
  userConfig: process.env[USER_CONFIG_ENV],
  skillsHome: process.env["KOICHI_SKILLS_HOME"],
};

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function ctx(connectionId: string, client: NonNullable<ConnectionContext["client"]>): ConnectionContext {
  return {
    connectionId,
    channel: "pipe",
    client,
    sendNotification: () => {},
    close: () => {},
    closed: false,
    bufferedBytes: () => 0,
  };
}

const ownerCtx = ctx("c-owner", { clientId: "owner", name: "owner", kind: "human", scopes: ["admin", "approve", "operate", "read"], projects: [] });
const agentCtx = ctx("c-agent", { clientId: "bot", name: "bot", kind: "agent", scopes: ["approve", "operate", "read"], projects: [] });
const execCtx = ctx("c-exec", { clientId: "exec", name: "exec", kind: "human", scopes: ["approve", "operate", "read"], projects: [] });

function opaqueWriteCommand(marker: string): string {
  return process.platform === "win32"
    ? `powershell -NoProfile -c "Set-Content -LiteralPath '${marker}' -Value x -NoNewline"`
    : `sh -c "printf x > '${marker}'"`;
}

interface Fixture {
  stateDir: string;
  projectRoot: string;
  marker: string;
  dispatcher: ReturnType<typeof createDispatcher>;
  sessions: SessionStore;
  db: ReturnType<typeof openLog>;
  envRunId: string;
  command: string;
  close(): Promise<void>;
}

async function setupFixture(prefix: string, mode: "build" | "smart", argsFor?: (base: string) => Record<string, unknown>): Promise<Fixture> {
  const base = tempDir(prefix);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "proj");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  process.env[USER_CONFIG_ENV] = join(base, "config.json");
  process.env["KOICHI_SKILLS_HOME"] = join(base, "skills-home");
  const command = opaqueWriteCommand("marker.txt");
  const db = openLog(join(stateDir, "harness.db"));
  const sessions = new SessionStore(db);
  const fanout = new Fanout({ db, sessions, pollMs: 10 });
  const dispatcher = createDispatcher({
    sessions,
    fanout,
    daemonVersion: "test",
    capabilities: [],
    db,
    stateDir,
    catalog: defaultCatalog(),
    providerFactory: () =>
      scripted([
        { proposals: [{ tool: "run_cmd", args: argsFor?.(base) ?? { command } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 },
        { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
      ]),
  });
  const envRunId = "env-run-1";
  db.query("INSERT INTO runs (id, status, tier, profile, created_at) VALUES (?, 'running', 'direct', 'coding', ?)").run(envRunId, new Date().toISOString());
  appendEvent(
    db,
    envRunId,
    "plan.amendment_approved",
    {
      approvedBy: "user",
      humanApprovalId: "prior-amend",
      updatedEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
    },
    { actor: "user" },
  );
  db.query("UPDATE runs SET status = 'succeeded' WHERE id = ?").run(envRunId);
  return {
    stateDir,
    projectRoot,
    marker: join(projectRoot, "marker.txt"),
    dispatcher,
    sessions,
    db,
    envRunId,
    command,
    async close() {
      await dispatcher.close();
      db.close();
    },
  };
}

async function newAmendSession(f: Fixture, mode: "build" | "smart"): Promise<{ sessionId: string; rec: ReturnType<SessionStore["get"]> }> {
  const { session } = (await f.dispatcher.handle("sessions.create", { projectRoot: f.projectRoot, mode }, ownerCtx)) as {
    session: { sessionId: string };
  };
  const rec = f.sessions.get(session.sessionId)!;
  rec.envelopeRun = f.envRunId;
  return { sessionId: session.sessionId, rec };
}

async function waitWaiting(sessions: SessionStore, sessionId: string): Promise<void> {
  const rec = sessions.get(sessionId)!;
  for (let i = 0; i < 300; i++) {
    if (rec.turn?.phase === "waiting") return;
    if (!rec.turn) break;
    await Bun.sleep(20);
  }
  throw new Error("turn did not pause");
}

async function waitIdle(sessions: SessionStore, sessionId: string): Promise<void> {
  const rec = sessions.get(sessionId)!;
  for (let i = 0; i < 300; i++) {
    if (!rec.turn) return;
    await Bun.sleep(20);
  }
  throw new Error("turn did not end");
}

afterEach(() => {
  if (prevEnv.userConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = prevEnv.userConfig;
  if (prevEnv.skillsHome === undefined) delete process.env["KOICHI_SKILLS_HOME"];
  else process.env["KOICHI_SKILLS_HOME"] = prevEnv.skillsHome;
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("run_cmd amendment asks use the normal human-only class check", () => {
  test("unit: only an always-ask-class run_cmd amendment is human-only", async () => {
    const f = await setupFixture("run-cmd-amend-unit-", "build");
    try {
      const baseAsk = { askId: "a", argHash: "h", proposalEventId: 1, kind: "amendment", askScope: "amendment", tool: "run_cmd" };
      const registry = defaultCatalog().base;
      expect(isHumanOnlyAsk(baseAsk, registry, { args: { command: f.command }, projectRoot: f.projectRoot, stateDir: f.stateDir })).toBe(true);
      expect(isHumanOnlyAsk(baseAsk, registry, { args: { command: "node -e \"console.log(1)\"" }, projectRoot: f.projectRoot, stateDir: f.stateDir })).toBe(false);
      expect(heldNeedsHuman({ askKind: "amendment", askScope: "amendment", tool: "run_cmd", effectClass: "opaque" })).toBe(true);
      expect(heldNeedsHuman({ askKind: "amendment", askScope: "amendment", tool: "run_cmd", effectClass: "process_spawn" })).toBe(false);
    } finally {
      await f.close();
    }
  });

  test("unit: agent clients and exec-policy may answer only an ordinary in-project command", () => {
    const ask = { kind: "amendment", tool: "run_cmd", effectClass: "opaque", outsideRoot: false };
    const agent = { kind: "agent" as const };
    const exec = { kind: "human" as const, autoApprovedBy: "exec-policy" as const };
    for (const who of [agent, exec]) {
      expect(mayAnswerRunCmdAmendment(ask, who)).toBe(true);
      expect(mayAnswerRunCmdAmendment({ ...ask, outsideRoot: true }, who)).toBe(false);
      expect(mayAnswerRunCmdAmendment({ ...ask, effectClass: "self_config" }, who)).toBe(false);
      expect(mayAnswerRunCmdAmendment({ ...ask, effectClass: "persistent_effect" }, who)).toBe(false);
      expect(mayAnswerRunCmdAmendment({ kind: "amendment", tool: "run_cmd" }, who)).toBe(false);
      expect(mayAnswerRunCmdAmendment({ ...ask, tool: "write_file" }, who)).toBe(false);
    }
    expect(mayAnswerRunCmdAmendment(ask, { ...agent, autoApprovedBy: "exec-policy" })).toBe(false);
  });

  test("build mode: agent, exec-policy and human accepted; an agent claiming exec-policy is logged as the agent", async () => {
    const f = await setupFixture("run-cmd-amend-build-", "build");
    try {
      const { sessionId, rec } = await newAmendSession(f, "build");
      await f.dispatcher.handle("prompt", { sessionId, text: "hi" }, ownerCtx);
      await waitWaiting(f.sessions, sessionId);
      const pend = rec!.turn!.pendingAsk!;
      expect(pend.kind).toBe("amendment");
      expect(pend.tool).toBe("run_cmd");

      const execAnswer = await f.dispatcher.handle(
        "approvals.respond",
        { sessionId, askId: pend.askId, argHash: pend.argHash, decision: "once", autoApprovedBy: "exec-policy" },
        execCtx,
      );
      expect(execAnswer).toEqual({ accepted: true });
      await waitIdle(f.sessions, sessionId);
      expect(existsSync(f.marker)).toBe(true);

      rmSync(f.marker, { force: true });
      const agent = await newAmendSession(f, "build");
      await f.dispatcher.handle("prompt", { sessionId: agent.sessionId, text: "hi" }, ownerCtx);
      await waitWaiting(f.sessions, agent.sessionId);
      const agentPend = agent.rec!.turn!.pendingAsk!;
      const agentAnswer = await f.dispatcher.handle(
        "approvals.respond",
        { sessionId: agent.sessionId, askId: agentPend.askId, argHash: agentPend.argHash, decision: "once", autoApprovedBy: "exec-policy" },
        agentCtx,
      );
      expect(agentAnswer).toEqual({ accepted: true });
      await waitIdle(f.sessions, agent.sessionId);
      const logged = f.db.query("SELECT payload FROM events WHERE kind = 'approval.answered' ORDER BY rowid DESC LIMIT 1").get() as { payload: string };
      const provenance = (JSON.parse(logged.payload) as { provenance: Record<string, unknown> }).provenance;
      expect(provenance).toMatchObject({ kind: "agent", clientId: "bot", human: false });
      expect(provenance["autoApprovedBy"]).toBeUndefined();
      expect(existsSync(f.marker)).toBe(true);

      rmSync(f.marker, { force: true });
      const human = await newAmendSession(f, "build");
      await f.dispatcher.handle("prompt", { sessionId: human.sessionId, text: "hi" }, ownerCtx);
      await waitWaiting(f.sessions, human.sessionId);
      const humanPend = human.rec!.turn!.pendingAsk!;
      const humanAnswer = await f.dispatcher.handle(
        "approvals.respond",
        { sessionId: human.sessionId, askId: humanPend.askId, argHash: humanPend.argHash, decision: "once" },
        ownerCtx,
      );
      expect(humanAnswer).toEqual({ accepted: true });
      await waitIdle(f.sessions, human.sessionId);
      expect(existsSync(f.marker)).toBe(true);
    } finally {
      await f.close();
    }
  });

  test("smart mode held: a human-only run_cmd call refuses agent and exec-policy, a person is accepted", async () => {
    const f = await setupFixture("run-cmd-amend-held-", "smart");
    try {
      const { sessionId } = await newAmendSession(f, "smart");
      await f.dispatcher.handle("prompt", { sessionId, text: "hi" }, ownerCtx);
      await waitIdle(f.sessions, sessionId);
      const listed = (await f.dispatcher.handle("held.list", { sessionId }, ownerCtx)) as {
        held: Array<{ heldId: string; argHash: string; humanOnly: boolean; tool: string }>;
      };
      expect(listed.held).toHaveLength(1);
      expect(listed.held[0]!.tool).toBe("run_cmd");
      expect(listed.held[0]!.humanOnly).toBe(true);
      const held = listed.held[0]!;
      const yes = { sessionId, answers: [{ heldId: held.heldId, argHash: held.argHash, decision: "yes" as const }] };

      const agentRes = (await f.dispatcher.handle("held.respond", yes, agentCtx)) as { results: Array<{ outcome: string }> };
      expect(agentRes.results[0]!.outcome).toBe("needs_human");
      const forgedRes = (await f.dispatcher.handle("held.respond", { ...yes, autoApprovedBy: "exec-policy" }, agentCtx)) as {
        results: Array<{ outcome: string }>;
      };
      expect(forgedRes.results[0]!.outcome).toBe("needs_human");
      expect(existsSync(f.marker)).toBe(false);

      const execRes = (await f.dispatcher.handle("held.respond", { ...yes, autoApprovedBy: "exec-policy" }, execCtx)) as {
        results: Array<{ outcome: string }>;
      };
      expect(execRes.results[0]!.outcome).toBe("needs_human");
      expect(existsSync(f.marker)).toBe(false);

      const human = await newAmendSession(f, "smart");
      await f.dispatcher.handle("prompt", { sessionId: human.sessionId, text: "hi" }, ownerCtx);
      await waitIdle(f.sessions, human.sessionId);
      const humanList = (await f.dispatcher.handle("held.list", { sessionId: human.sessionId }, ownerCtx)) as {
        held: Array<{ heldId: string; argHash: string; humanOnly: boolean }>;
      };
      const humanHeld = humanList.held[0]!;
      const humanRes = (await f.dispatcher.handle(
        "held.respond",
        { sessionId: human.sessionId, answers: [{ heldId: humanHeld.heldId, argHash: humanHeld.argHash, decision: "yes" }] },
        ownerCtx,
      )) as { results: Array<{ outcome: string }> };
      expect(humanRes.results[0]!.outcome).toBe("accepted");
      await waitIdle(f.sessions, human.sessionId);
      for (let i = 0; i < 100 && !existsSync(f.marker); i++) await Bun.sleep(20);
      expect(existsSync(f.marker)).toBe(true);
    } finally {
      await f.close();
    }
  });

  const outsideCases: Array<[string, (base: string) => Record<string, unknown>]> = [
    ["a working folder outside the project", (base) => ({ command: opaqueWriteCommand("out.txt"), cwd: base })],
    ["a copy to a path outside the project", (base) => ({ command: `cp a.txt "${join(base, "out.txt").replaceAll("\\", "/")}"` })],
  ];
  for (const [name, argsFor] of outsideCases) {
    test(`build mode: ${name} needs a person`, async () => {
      const f = await setupFixture("run-cmd-amend-out-", "build", argsFor);
      try {
        writeFileSync(join(f.projectRoot, "a.txt"), "x");
        const { sessionId, rec } = await newAmendSession(f, "build");
        await f.dispatcher.handle("prompt", { sessionId, text: "hi" }, ownerCtx);
        await waitWaiting(f.sessions, sessionId);
        const pend = rec!.turn!.pendingAsk!;
        expect(pend).toMatchObject({ kind: "amendment", tool: "run_cmd", outsideRoot: true });
        const answer = { sessionId, askId: pend.askId, argHash: pend.argHash, decision: "once" };
        await expect(f.dispatcher.handle("approvals.respond", answer, agentCtx)).rejects.toThrow("needs a human answer");
        await expect(f.dispatcher.handle("approvals.respond", { ...answer, autoApprovedBy: "exec-policy" }, execCtx)).rejects.toThrow("needs a human answer");
        expect(existsSync(join(f.projectRoot, "..", "out.txt"))).toBe(false);
      } finally {
        await f.close();
      }
    });

    test(`smart mode held: ${name} needs a person`, async () => {
      const f = await setupFixture("run-cmd-amend-out-", "smart", argsFor);
      try {
        writeFileSync(join(f.projectRoot, "a.txt"), "x");
        const { sessionId } = await newAmendSession(f, "smart");
        await f.dispatcher.handle("prompt", { sessionId, text: "hi" }, ownerCtx);
        await waitIdle(f.sessions, sessionId);
        const { held } = (await f.dispatcher.handle("held.list", { sessionId }, ownerCtx)) as {
          held: Array<{ heldId: string; argHash: string; humanOnly: boolean }>;
        };
        expect(held).toHaveLength(1);
        expect(held[0]!.humanOnly).toBe(true);
        const yes = { sessionId, answers: [{ heldId: held[0]!.heldId, argHash: held[0]!.argHash, decision: "yes" as const }] };
        for (const [params, who] of [[yes, agentCtx], [{ ...yes, autoApprovedBy: "exec-policy" }, execCtx]] as const) {
          const res = (await f.dispatcher.handle("held.respond", params, who)) as { results: Array<{ outcome: string }> };
          expect(res.results[0]!.outcome).toBe("needs_human");
        }
        expect(existsSync(join(f.projectRoot, "..", "out.txt"))).toBe(false);
      } finally {
        await f.close();
      }
    });
  }
});
