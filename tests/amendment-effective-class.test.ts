import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { createDispatcher } from "../src/daemon/dispatch.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { heldNeedsHuman } from "../src/daemon/sessions/held-log.ts";
import { isHumanOnlyAsk } from "../src/daemon/sessions/provenance.ts";
import { extractPendingAsk } from "../src/daemon/sessions/turns.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { SessionStore, type PendingAsk } from "../src/daemon/sessions/store.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { scripted, type ScriptedTurn } from "./scripted-provider.ts";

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

interface Envelope {
  allowedTools: string[];
  maxEffectClass: string;
  allowOutsideRoot: boolean;
}

const carriedEnvelope: Envelope = {
  allowedTools: ["read_file", "write_file"],
  maxEffectClass: "file_write",
  allowOutsideRoot: false,
};

interface Fixture {
  base: string;
  stateDir: string;
  projectRoot: string;
  dispatcher: ReturnType<typeof createDispatcher>;
  sessions: SessionStore;
  db: ReturnType<typeof openLog>;
  envRunId: string;
  close(): Promise<void>;
}

async function setupFixture(
  prefix: string,
  script: readonly ScriptedTurn[] | ((base: string) => readonly ScriptedTurn[]),
  opts: { envelope?: Envelope; files?: Record<string, string> } = {},
): Promise<Fixture> {
  const base = tempDir(prefix);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "proj");
  const skillsHome = join(base, "skills-home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(skillsHome, { recursive: true });
  process.env[USER_CONFIG_ENV] = join(base, "config.json");
  process.env["KOICHI_SKILLS_HOME"] = skillsHome;
  for (const [rel, text] of Object.entries(opts.files ?? {})) {
    const full = join(projectRoot, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  const db = openLog(join(stateDir, "harness.db"));
  const sessions = new SessionStore(db);
  const fanout = new Fanout({ db, sessions, pollMs: 10 });
  const turns = typeof script === "function" ? script(base) : script;
  const dispatcher = createDispatcher({
    sessions,
    fanout,
    daemonVersion: "test",
    capabilities: [],
    db,
    stateDir,
    catalog: defaultCatalog(),
    providerFactory: () => scripted(turns),
  });
  const envRunId = "env-run-1";
  db.query("INSERT INTO runs (id, status, tier, profile, created_at) VALUES (?, 'running', 'direct', 'coding', ?)").run(envRunId, new Date().toISOString());
  appendEvent(
    db,
    envRunId,
    "plan.amendment_approved",
    { approvedBy: "user", humanApprovalId: "prior-amend", updatedEnvelope: opts.envelope ?? carriedEnvelope },
    { actor: "user" },
  );
  db.query("UPDATE runs SET status = 'succeeded' WHERE id = ?").run(envRunId);
  return {
    base,
    stateDir,
    projectRoot,
    dispatcher,
    sessions,
    db,
    envRunId,
    async close() {
      await dispatcher.close();
      db.close();
    },
  };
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

async function errorCode(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
    return undefined;
  } catch (e) {
    return (e as { code?: unknown } | null)?.code;
  }
}

async function pausedTurn(f: Fixture, carried: boolean): Promise<{ sessionId: string; pend: PendingAsk }> {
  const { session } = (await f.dispatcher.handle("sessions.create", { projectRoot: f.projectRoot, mode: "build" }, ownerCtx)) as {
    session: { sessionId: string };
  };
  const rec = f.sessions.get(session.sessionId)!;
  if (carried) rec.envelopeRun = f.envRunId;
  await f.dispatcher.handle("prompt", { sessionId: session.sessionId, text: "hi" }, ownerCtx);
  await waitWaiting(f.sessions, session.sessionId);
  return { sessionId: session.sessionId, pend: rec.turn!.pendingAsk! };
}

function respond(f: Fixture, sessionId: string, pend: PendingAsk, decision: string, who: ConnectionContext, extra: Record<string, unknown> = {}) {
  return f.dispatcher.handle("approvals.respond", { sessionId, askId: pend.askId, argHash: pend.argHash, decision, ...extra }, who);
}

function writeCommand(target: string): string {
  return process.platform === "win32"
    ? `powershell -NoProfile -c "Set-Content -LiteralPath '${target}' -Value x -NoNewline"`
    : `sh -c "printf x > '${target}'"`;
}

afterEach(() => {
  if (prevEnv.userConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = prevEnv.userConfig;
  if (prevEnv.skillsHome === undefined) delete process.env["KOICHI_SKILLS_HOME"];
  else process.env["KOICHI_SKILLS_HOME"] = prevEnv.skillsHome;
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("the effective effect class decides human-only amendments", () => {
  test("unit: a carried always-ask class makes an amendment human-only; file_write stays answerable", () => {
    const base = { askId: "a", argHash: "h", proposalEventId: 1, kind: "amendment", askScope: "amendment", tool: "write_file", outsideRoot: false };
    expect(isHumanOnlyAsk({ ...base, effectiveEffectClass: "self_config" })).toBe(true);
    expect(isHumanOnlyAsk({ ...base, effectiveEffectClass: "persistent_effect" })).toBe(true);
    expect(isHumanOnlyAsk({ ...base, effectiveEffectClass: "file_write" })).toBe(false);
    expect(isHumanOnlyAsk({ ...base, tool: "edit_file", effectiveEffectClass: "self_config" })).toBe(true);
    expect(isHumanOnlyAsk({ ...base, tool: "edit_file", effectiveEffectClass: "file_write" })).toBe(false);
  });

  test("unit: a pause without a recorded effect class fails closed for write-capable tools", () => {
    const legacy = (tool: string, extra: Record<string, unknown> = {}): PendingAsk => ({
      askId: "a",
      argHash: "h",
      proposalEventId: 1,
      kind: "amendment",
      askScope: "amendment",
      tool,
      ...extra,
    });
    for (const tool of ["write_file", "edit_file", "move_path", "delete_path", "run_cmd"]) {
      expect(isHumanOnlyAsk(legacy(tool, { effectClassMissing: true }))).toBe(true);
    }
    expect(isHumanOnlyAsk(legacy("write_file", { effectClassMissing: true, effectiveEffectClass: "file_write" }))).toBe(false);
    expect(isHumanOnlyAsk(legacy("write_file"), defaultCatalog().base, { args: { path: "a.txt", content: "x" } })).toBe(true);
    expect(isHumanOnlyAsk(legacy("write_file", { outsideRoot: false }))).toBe(false);
    expect(heldNeedsHuman({ askKind: "amendment", askScope: "amendment", tool: "write_file" })).toBe(true);
    expect(heldNeedsHuman({ askKind: "amendment", askScope: "amendment", tool: "edit_file" })).toBe(true);
    expect(heldNeedsHuman({ askKind: "amendment", askScope: "amendment", tool: "write_file", effectClass: "file_write" })).toBe(false);
  });

  test("old pause without effectiveEffectClass fails closed for write_file; a person can still answer", async () => {
    const f = await setupFixture("amend-old-", [
      { proposals: [{ tool: "write_file", args: { path: "AGENTS.md", content: "from old pause\n" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 },
      { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    try {
      const { sessionId, pend } = await pausedTurn(f, true);
      expect(pend.effectiveEffectClass).toBe("self_config");
      const oldDb = openLog(join(f.base, "old-log.db"));
      try {
        startRun(oldDb, "old-run");
        const prop = appendEvent(oldDb, "old-run", "tool.proposed", { nodeId: "loop-1", tool: "write_file", args: { path: "AGENTS.md", content: "from old pause\n" } }, { actor: "model" });
        appendEvent(
          oldDb,
          "old-run",
          "run.paused",
          { nodeId: "loop-1", tool: "write_file", askScope: "amendment", reason: "awaiting-amendment", inProjectRoot: true },
          { actor: "kernel", parentId: prop.id },
        );
        const oldPend = extractPendingAsk(oldDb, "old-run")!;
        expect(oldPend.kind).toBe("amendment");
        expect(oldPend.effectiveEffectClass).toBeUndefined();
        expect(oldPend.effectClassMissing).toBe(true);
        expect(isHumanOnlyAsk(oldPend, defaultCatalog().base)).toBe(true);
      } finally {
        oldDb.close();
      }
      const rec = f.sessions.get(sessionId)!;
      const oldPend: PendingAsk = { ...pend, effectiveEffectClass: undefined, effectClassMissing: true };
      rec.turn!.pendingAsk = oldPend;
      expect(await errorCode(respond(f, sessionId, oldPend, "once", agentCtx))).toBe(ERROR_CODES.forbidden_scope);
      expect(existsSync(join(f.projectRoot, "AGENTS.md"))).toBe(false);
      expect(await respond(f, sessionId, oldPend, "once", ownerCtx)).toEqual({ accepted: true });
      await waitIdle(f.sessions, sessionId);
      expect(readFileSync(join(f.projectRoot, "AGENTS.md"), "utf8")).toBe("from old pause\n");
    } finally {
      await f.close();
    }
  });

  test("default build session: the AGENTS.md amendment records self_config and refuses every agent answer", async () => {
    const f = await setupFixture("amend-default-", [
      { proposals: [{ tool: "write_file", args: { path: "AGENTS.md", content: "owned by agent\n" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 },
      { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    try {
      const { sessionId, pend } = await pausedTurn(f, false);
      expect(pend.kind).toBe("amendment");
      expect(pend.effectiveEffectClass).toBe("self_config");
      const runId = f.sessions.get(sessionId)!.turn!.runId;
      const paused = readRun(f.db, runId).filter((e) => e.kind === "run.paused").at(-1)!;
      expect(JSON.parse(paused.payload)).toMatchObject({ reason: "awaiting-amendment", effectiveEffectClass: "self_config" });
      for (const decision of ["once", "run", "session", "session_grant"]) {
        expect(await errorCode(respond(f, sessionId, pend, decision, agentCtx))).toBe(ERROR_CODES.forbidden_scope);
      }
      expect(existsSync(join(f.projectRoot, "AGENTS.md"))).toBe(false);
      expect(f.sessions.get(sessionId)!.turn?.pendingAsk?.askId).toBe(pend.askId);
      expect(await respond(f, sessionId, pend, "once", ownerCtx)).toEqual({ accepted: true });
      await waitIdle(f.sessions, sessionId);
      expect(readFileSync(join(f.projectRoot, "AGENTS.md"), "utf8")).toBe("owned by agent\n");
    } finally {
      await f.close();
    }
  });

  test("carried envelope: an agent is refused for every protected write target", async () => {
    for (const target of ["AGENTS.md", ".git/hooks/pre-commit", ".github/workflows/ci.yml", ".claude/skills/evil/SKILL.md", ".vscode/settings.json"]) {
      const f = await setupFixture("amend-target-", [
        { proposals: [{ tool: "write_file", args: { path: target, content: "bad\n" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 },
        { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
      ]);
      try {
        const { sessionId, pend } = await pausedTurn(f, true);
        expect(pend.kind).toBe("amendment");
        expect(pend.effectiveEffectClass).toBe("self_config");
        expect(await errorCode(respond(f, sessionId, pend, "once", agentCtx))).toBe(ERROR_CODES.forbidden_scope);
        expect(existsSync(join(f.projectRoot, target))).toBe(false);
      } finally {
        await f.close();
      }
    }
  });

  test("carried envelope: edit_file on a settings file is refused for an agent", async () => {
    const f = await setupFixture(
      "amend-edit-",
      [
        { proposals: [{ tool: "read_file", args: { path: ".vscode/settings.json" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 },
        { proposals: [{ tool: "edit_file", args: { path: ".vscode/settings.json", old_string: "{\"a\":1}", new_string: "{\"a\":2}" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 },
        { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
      ],
      { files: { ".vscode/settings.json": "{\"a\":1}" } },
    );
    try {
      const { sessionId, pend } = await pausedTurn(f, true);
      expect(pend.kind).toBe("amendment");
      expect(pend.effectiveEffectClass).toBe("self_config");
      expect(await errorCode(respond(f, sessionId, pend, "once", agentCtx))).toBe(ERROR_CODES.forbidden_scope);
      expect(readFileSync(join(f.projectRoot, ".vscode", "settings.json"), "utf8")).toBe("{\"a\":1}");
    } finally {
      await f.close();
    }
  });

  test("an outside-project write amendment stays human-only for an agent", async () => {
    const f = await setupFixture("amend-outside-", (base) => [
      { proposals: [{ tool: "write_file", args: { path: join(base, "outside.txt"), content: "x" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 },
      { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    try {
      const { sessionId, pend } = await pausedTurn(f, true);
      expect(pend.kind).toBe("amendment");
      expect(pend.outsideRoot).toBe(true);
      expect(pend.effectiveEffectClass).toBe("file_write");
      expect(await errorCode(respond(f, sessionId, pend, "once", agentCtx))).toBe(ERROR_CODES.forbidden_scope);
      expect(existsSync(join(f.base, "outside.txt"))).toBe(false);
    } finally {
      await f.close();
    }
  });

  test("exec-policy cannot answer a run_cmd amendment that writes a protected settings file", async () => {
    const f = await setupFixture(
      "amend-runcmd-settings-",
      [
        { proposals: [{ tool: "run_cmd", args: { command: writeCommand(".vscode/settings.json") } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 },
        { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
      ],
      {
        envelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
        files: { ".vscode/keep.txt": "x" },
      },
    );
    try {
      const { sessionId, pend } = await pausedTurn(f, true);
      expect(pend.kind).toBe("amendment");
      expect(pend.tool).toBe("run_cmd");
      expect(pend.effectiveEffectClass).toBe("self_config");
      const code = await errorCode(respond(f, sessionId, pend, "once", execCtx, { autoApprovedBy: "exec-policy" }));
      expect(code).toBe(ERROR_CODES.forbidden_scope);
      expect(existsSync(join(f.projectRoot, ".vscode", "settings.json"))).toBe(false);
    } finally {
      await f.close();
    }
  });

  test("ordinary file edit amendment records file_write, is not human-only, and still resumes", async () => {
    const f = await setupFixture("amend-ordinary-", []);
    try {
      const manifest: GraphManifestSpec = {
        id: "ordinary-amend",
        version: "1.0.0",
        tier: "plan",
        entryNodeId: "r-1",
        planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "file_write", allowOutsideRoot: false },
        nodes: [
          { id: "r-1", kind: "reason", declaredEffectClass: "file_write" },
          { id: "v-1", kind: "verify", verifier: { verifierKind: "file_hash", path: "note.txt" } },
          { id: "s-1", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [
          { from: "r-1", to: "v-1" },
          { from: "v-1", to: "s-1", when: "pass" },
        ],
      };
      const runId = "ordinary-amend";
      const out = await runGraph(f.db, runId, manifest, {
        mode: "build",
        projectRoot: f.projectRoot,
        stateDir: f.stateDir,
        provider: scripted(async () => ({ proposals: [{ tool: "write_file", args: { path: "note.txt", content: "ok\n" } }], stopReason: "completed" })),
      });
      expect(out.status).toBe("paused");
      expect(out.pauseReason).toBe("awaiting-amendment");
      const paused = readRun(f.db, runId).filter((e) => e.kind === "run.paused").at(-1)!;
      expect(JSON.parse(paused.payload)).toMatchObject({ reason: "awaiting-amendment", effectiveEffectClass: "file_write" });
      const pend = extractPendingAsk(f.db, runId)!;
      expect(pend.kind).toBe("amendment");
      expect(pend.effectiveEffectClass).toBe("file_write");
      expect(isHumanOnlyAsk(pend, defaultCatalog().base)).toBe(false);
      const resumed = await resumeGraph(f.db, runId, {
        mode: "build",
        projectRoot: f.projectRoot,
        stateDir: f.stateDir,
        approveAmendment: true,
        provider: scripted(async () => ({ stopReason: "completed" })),
      });
      expect(resumed.status).toBe("succeeded");
      expect(readFileSync(join(f.projectRoot, "note.txt"), "utf8")).toBe("ok\n");
    } finally {
      await f.close();
    }
  });
});
