import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { addLedgerEntry } from "../src/context/ledger/store.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { createDispatcher, type DispatcherOptions } from "../src/daemon/dispatch.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { isHumanOnlyAsk } from "../src/daemon/sessions/provenance.ts";
import { SessionStore, type ActiveTurn, type PendingAsk } from "../src/daemon/sessions/store.ts";
import { outsideApprovalsPath } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { SkillCheckStore } from "../src/skills/check-store.ts";
import { findSkills } from "../src/skills/find.ts";
import { skillSettingsPath } from "../src/skills/settings-store.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import type { Provider } from "../src/providers/types.ts";
import { scripted } from "./scripted-provider.ts";

const PROGRAM = "editor";
const ACTORS = ["person", "program", "agent"] as const;
type Actor = (typeof ACTORS)[number];
const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function ctxFor(actor: Actor): ConnectionContext {
  const client =
    actor === "person"
      ? { clientId: "c-person", name: "owner", kind: "human" as const, scopes: ["read", "operate", "approve", "admin"], projects: [] }
      : actor === "program"
        ? {
            clientId: "c-program",
            name: PROGRAM,
            kind: "agent" as const,
            actsAsUser: true as const,
            scopes: ["read", "operate", "approve", "admin"],
            projects: [],
          }
        : { clientId: "c-agent", name: "bot", kind: "agent" as const, scopes: ["read", "operate", "approve", "admin"], projects: [] };
  return {
    connectionId: `conn-${actor}`,
    closed: false,
    client,
    channel: "pipe",
    bufferedBytes: () => 0,
    sendNotification() {},
    close() {},
  } as unknown as ConnectionContext;
}

interface Env {
  base: string;
  root: string;
  stateDir: string;
  skillsHome: string;
  db: ReturnType<typeof openLog>;
  sessions: SessionStore;
  dispatcher: ReturnType<typeof createDispatcher>;
  providerFactory: () => Provider;
}

const defaultProvider = (): Provider => scripted(() => ({ finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 }));
const tableItem = (root: string) => outsideItem("mcp-server", "docs", { command: "node" }, { layer: "user", definedIn: "config.json", projectRoot: root });

async function makeEnv(): Promise<Env> {
  const base = mkdtempSync(join(tmpdir(), "program-table-"));
  roots.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  const skillsHome = join(base, "home");
  for (const d of [root, stateDir, skillsHome]) mkdirSync(d, { recursive: true });
  process.env["KOICHI_SKILLS_HOME"] = skillsHome;
  const db = openLog(":memory:");
  const sessions = new SessionStore(db);
  const fanout = new Fanout({ db, sessions });
  const env = {
    base,
    root,
    stateDir,
    skillsHome,
    db,
    sessions,
    providerFactory: defaultProvider,
  } as Env;
  env.dispatcher = createDispatcher({
    sessions,
    fanout,
    daemonVersion: "test",
    capabilities: [],
    db,
    stateDir,
    catalog: defaultCatalog(),
    outsideItems: (projectRoot: string) => [tableItem(projectRoot)],
    providerFactory: () => env.providerFactory(),
  } as DispatcherOptions);
  env.dispatcher = env.dispatcher;
  (env as unknown as { fanout: Fanout }).fanout = fanout;
  return env;
}

async function closeEnv(env: Env): Promise<void> {
  await env.dispatcher.close();
  (env as unknown as { fanout: Fanout }).fanout.close();
  env.db.close();
  delete process.env["KOICHI_SKILLS_HOME"];
  rmSync(env.base, { recursive: true, force: true });
}

async function call(env: Env, method: string, params: object, actor: Actor): Promise<{ ok: true; value: unknown } | { ok: false; refused: string }> {
  try {
    return { ok: true, value: await env.dispatcher.handle(method, params, ctxFor(actor)) };
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    return { ok: false, refused: typeof code === "number" ? String(code) : (e instanceof Error ? e.message : String(e)) };
  }
}

interface Result {
  allowed: boolean;
  evidence?: string;
  refused?: string;
}

interface Row {
  name: string;
  run: (env: Env, actor: Actor) => Promise<Result>;
  programLog?: "record" | "none";
  agent?: "refused" | "allowed";
  agentRefusal?: "error" | "outcome" | "no-effect";
}

async function createSession(env: Env): Promise<string> {
  const res = await call(env, "sessions.create", { projectRoot: env.root, mode: "build" }, "person");
  if (!res.ok) throw new Error(`sessions.create failed: ${res.refused}`);
  return (res.value as { session: { sessionId: string } }).session.sessionId;
}

function latestPayload(env: Env, kind: string): string {
  const row = env.db.query("SELECT payload FROM events WHERE kind = ? ORDER BY id DESC LIMIT 1").get(kind) as { payload: string } | null;
  return row?.payload ?? "";
}

function askRow(name: string, pending: Partial<PendingAsk>): Row {
  return {
    name,
    async run(env, actor) {
      const sid = await createSession(env);
      const rec = env.sessions.get(sid)!;
      const begun = env.sessions.beginTurn(sid);
      startRun(env.db, begun.runId);
      const pendingAsk: PendingAsk = {
        askId: "p1",
        argHash: "h1",
        proposalEventId: 1,
        kind: "tool",
        ...pending,
      };
      const turn = {
        runId: begun.runId,
        controller: new AbortController(),
        phase: "waiting",
        pendingAsk,
        execBase: { mode: "build", projectRoot: env.root, stateDir: env.stateDir },
        settled: Promise.resolve(),
      } as unknown as ActiveTurn;
      rec.turn = turn;
      const res = await call(env, "approvals.respond", { sessionId: sid, askId: "p1", argHash: "h1", decision: "once" }, actor);
      if (!res.ok) return { allowed: false, refused: res.refused };
      if ((res.value as { accepted?: boolean }).accepted !== true) return { allowed: false, refused: "not accepted" };
      await (turn.settled as Promise<void>);
      return { allowed: true, evidence: latestPayload(env, "approval.answered") };
    },
  };
}

function heldRow(decision: "yes" | "no"): Row {
  return {
    name: `held item ${decision}`,
    agent: decision === "no" ? "allowed" : "refused",
    agentRefusal: "outcome",
    programLog: decision === "yes" ? "record" : "record",
    async run(env, actor) {
      const sid = await createSession(env);
      const begun = env.sessions.beginTurn(sid);
      startRun(env.db, begun.runId);
      const hash = "a".repeat(64);
      const held = appendEvent(
        env.db,
        begun.runId,
        "action.held",
        { tool: "run_cmd", proposalId: 999999, argHash: hash, askKind: "tool", irreversible: true, askScope: "always_ask_class", reason: "check" },
        { actor: "kernel" },
      );
      const res = await call(env, "held.respond", { sessionId: sid, answers: [{ heldId: `h${held.id}`, argHash: hash, decision }] }, actor);
      if (!res.ok) return { allowed: false, refused: res.refused };
      const outcome = (res.value as { results: Array<{ outcome: string }> }).results[0]!.outcome;
      if (outcome !== "accepted") return { allowed: false, refused: outcome };
      return { allowed: true, evidence: latestPayload(env, "held.answered") };
    },
  };
}

function ledgerRow(method: "ledger.confirm" | "ledger.remove"): Row {
  return {
    name: method,
    async run(env, actor) {
      const sid = await createSession(env);
      addLedgerEntry(env.db, sid, { sessionId: sid }, { kind: "rule", text: "never push", source: "user_message", seq: 1 });
      const res = await call(env, method, { sessionId: sid, id: "c1" }, actor);
      if (!res.ok) return { allowed: false, refused: res.refused };
      const kind = method === "ledger.confirm" ? "constraint.confirmed" : "constraint.retired";
      return { allowed: true, evidence: latestPayload(env, kind) };
    },
  };
}

function slashRow(command: string, setup: boolean): Row {
  return {
    name: command.split(" ")[0]!,
    async run(env, actor) {
      const sid = await createSession(env);
      if (setup) addLedgerEntry(env.db, sid, { sessionId: sid }, { kind: "rule", text: "never push", source: "user_message", seq: 1 });
      const res = await call(env, "prompt", { sessionId: sid, text: command }, actor);
      if (!res.ok) return { allowed: false, refused: res.refused };
      const kind = command.startsWith("/retire") ? "constraint.retired" : "constraint.added";
      const payload = latestPayload(env, kind);
      if (payload === "") return { allowed: false, refused: "no ledger entry" };
      return { allowed: true, evidence: payload };
    },
  };
}

function writeHomeSkill(env: Env): string {
  const dir = join(env.skillsHome, ".agents", "skills", "demo");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), "---\nname: demo\ndescription: Demo skill\n---\nBody\n", "utf8");
  return findSkills({ home: env.skillsHome, projectRoot: env.root, projectTrusted: false }).skills.find((s) => s.name === "demo")!.hash;
}

const ROWS: Row[] = [
  askRow("human-only ask: self_config", { kind: "amendment", tool: "write_file", effectiveEffectClass: "self_config" }),
  askRow("human-only ask: persistent_effect", { kind: "amendment", tool: "run_cmd", effectiveEffectClass: "persistent_effect" }),
  askRow("human-only ask: outside root", { kind: "tool", tool: "write_file", askScope: "outside_root" }),
  heldRow("yes"),
  heldRow("no"),
  {
    name: "outside item approve",
    async run(env, actor) {
      const item = tableItem(env.root);
      const seen = inspectItem(item, { projectRoot: env.root });
      const res = await call(env, "outside.approve", { projectRoot: env.root, kind: "mcp-server", name: "docs", hash: seen.hash }, actor);
      if (!res.ok) return { allowed: false, refused: res.refused };
      return { allowed: true, evidence: readFileSync(outsideApprovalsPath(env.stateDir), "utf8") };
    },
  },
  {
    name: "outside item remove",
    programLog: "none",
    async run(env, actor) {
      const item = tableItem(env.root);
      const seen = inspectItem(item, { projectRoot: env.root });
      const { OutsideApprovals } = await import("../src/outside/approvals.ts");
      new OutsideApprovals(env.stateDir).approve(item, seen, { clientId: "setup", name: "owner", kind: "human", scopes: ["admin"] });
      const res = await call(env, "outside.remove", { kind: "mcp-server", name: "docs" }, actor);
      if (!res.ok) return { allowed: false, refused: res.refused };
      return { allowed: true, evidence: JSON.stringify(res.value) };
    },
  },
  {
    name: "folder trust (folders.add)",
    async run(env, actor) {
      const sid = await createSession(env);
      const folder = join(env.base, `trusted-${actor}`);
      mkdirSync(folder);
      const res = await call(env, "folders.add", { sessionId: sid, path: folder }, actor);
      if (!res.ok) return { allowed: false, refused: res.refused };
      return { allowed: true, evidence: latestPayload(env, "folder.trusted") };
    },
  },
  ledgerRow("ledger.confirm"),
  ledgerRow("ledger.remove"),
  {
    name: "skills.set",
    async run(env, actor) {
      writeHomeSkill(env);
      const res = await call(env, "skills.set", { projectRoot: env.root, name: "demo", layer: "user", use: "manual" }, actor);
      if (!res.ok) return { allowed: false, refused: res.refused };
      return { allowed: true, evidence: readFileSync(skillSettingsPath(env.stateDir), "utf8") };
    },
  },
  {
    name: "skills.accept",
    async run(env, actor) {
      const hash = writeHomeSkill(env);
      new SkillCheckStore(env.stateDir).saveCheck({ hash, outcome: "flagged", findings: [{ kind: "prompt", quote: "x" }], model: "m", at: "2026-01-01T00:00:00.000Z" });
      const res = await call(env, "skills.accept", { projectRoot: env.root, name: "demo", hash }, actor);
      if (!res.ok) return { allowed: false, refused: res.refused };
      return { allowed: true, evidence: readFileSync(skillSettingsPath(env.stateDir), "utf8") };
    },
  },
  slashRow("/rule never push", false),
  slashRow("/retire c1", true),
  {
    name: "prompt becoming a ledger rule",
    agentRefusal: "no-effect",
    async run(env, actor) {
      const sid = await createSession(env);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let used = false;
      env.providerFactory = () =>
        scripted(async () => {
          if (!used) {
            used = true;
            await gate;
          }
          return { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 };
        });
      let ok = true;
      try {
        await env.dispatcher.handle("prompt", { sessionId: sid, text: "Never push to main." }, ctxFor(actor));
      } catch (e) {
        ok = false;
      }
      if (!ok) return { allowed: false, refused: "prompt refused" };
      const turn = env.sessions.get(sid)?.turn;
      if (!turn) return { allowed: false, refused: "no turn" };
      turn.execBase.codeGraph = effectiveCodeGraph({ ledger: true }, undefined);
      release();
      await turn.settled;
      const payload = latestPayload(env, "constraint.added");
      if (payload === "") return { allowed: false, refused: "no rule" };
      return { allowed: true, evidence: payload };
    },
  },
];

describe("person-only action table", () => {
  test("a graph ask node ask is human-only", () => {
    expect(isHumanOnlyAsk({ askId: "a1", argHash: "h1", proposalEventId: 0, kind: "ask_node" })).toBe(true);
  });
  for (const row of ROWS) {
    test(row.name, async () => {
      for (const actor of ACTORS) {
        const env = await makeEnv();
        try {
          const res = await row.run(env, actor);
          if (actor === "agent" && row.agent === "allowed") {
            expect(res.allowed).toBe(true);
            continue;
          }
          if (actor === "agent") {
            expect(res.allowed).toBe(false);
            expect(res.refused).toBeTruthy();
            if (row.agentRefusal === "error") expect(res.refused).not.toBe("no-effect");
            continue;
          }
          expect(res.allowed, `${actor} on ${row.name}`).toBe(true);
          if (actor === "program" && row.programLog !== "none") expect(res.evidence ?? "").toContain(PROGRAM);
        } finally {
          await closeEnv(env);
        }
      }
    }, 30_000);
  }
});
