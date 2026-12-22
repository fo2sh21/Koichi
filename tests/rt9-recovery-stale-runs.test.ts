import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { recoverSessions } from "../src/daemon/sessions/recovery.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const dirs: string[] = [];
const prevConfig = process.env.KOICHI_USER_CONFIG;
afterAll(() => {
  if (prevConfig === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = prevConfig;
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(prefix: string) {
  const base = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  const db = openLog(":memory:");
  const sessions = new SessionStore(db);
  const deps: SessionDeps = {
    db,
    sessions,
    fanout: new Fanout({ db, sessions }),
    stateDir,
    catalog: defaultCatalog(),
  };
  return { base, root, stateDir, db, deps };
}

function restart(deps: SessionDeps): SessionDeps {
  const sessions = new SessionStore(deps.db);
  return { ...deps, sessions, fanout: new Fanout({ db: deps.db, sessions }) };
}

function loopManifest(): GraphManifestSpec {
  return {
    id: "rt9-wait-loop",
    version: "1.0.0",
    tier: "direct",
    planEnvelope: { allowedTools: ["ask_user", "run_cmd", "read_file"], maxEffectClass: "opaque", allowOutsideRoot: true },
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

const profile = { ...OPENCODE_GO, passBack: "none" as const };

async function addPausedAsk(h: ReturnType<typeof scratch>, sessionId?: string): Promise<{ sessionId: string; runId: string }> {
  const sid = sessionId ?? h.deps.sessions.create({ projectRoot: h.root, mode: "build" }).sessionId;
  const runId = h.deps.sessions.beginTurn(sid).runId;
  const provider = createStubProvider(() =>
    stubTurn({ text: "asking", calls: [{ name: "ask_user", args: { question: "Q?", options: ["A", "B"], why: "need a decision" } }] }),
  );
  const out = await runGraph(h.db, runId, loopManifest(), {
    mode: "build",
    projectRoot: h.root,
    stateDir: h.stateDir,
    provider,
    profile,
  });
  expect(out.status).toBe("paused");
  return { sessionId: sid, runId };
}

function statusOf(db: ReturnType<typeof openLog>, runId: string): string {
  return (db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string }).status;
}

function setStatus(db: ReturnType<typeof openLog>, runId: string, status: string): void {
  db.query("UPDATE runs SET status = ? WHERE id = ?").run(status, runId);
}

describe("rt9 stale older runs end during recovery", () => {
  test("stale non-terminal non-latest runs end, except paused runs still referenced and the control run", async () => {
    const h = scratch("rt9-wait-sweep-");
    try {
      const plain = () => createStubProvider([stubTurn({ text: "done" })]);
      const a = h.deps.sessions.create({ projectRoot: h.root, mode: "build" });
      const a1 = h.deps.sessions.beginTurn(a.sessionId).runId;
      startRun(h.db, a1);
      setStatus(h.db, a1, "paused");
      const a2 = h.deps.sessions.beginTurn(a.sessionId).runId;
      startRun(h.db, a2);
      setStatus(h.db, a2, "running");
      const { runId: a3 } = await addPausedAsk(h, a.sessionId);

      const b = h.deps.sessions.create({ projectRoot: h.root, mode: "build" });
      const b1 = h.deps.sessions.beginTurn(b.sessionId).runId;
      startRun(h.db, b1);
      setStatus(h.db, b1, "paused");
      const b2 = h.deps.sessions.beginTurn(b.sessionId).runId;
      await runGraph(h.db, b2, loopManifest(), {
        mode: "build",
        projectRoot: h.root,
        stateDir: h.stateDir,
        provider: plain(),
        profile,
        handover: { fromRunId: b1 },
      });

      const c = h.deps.sessions.create({ projectRoot: h.root, mode: "build" });
      const c1 = h.deps.sessions.beginTurn(c.sessionId).runId;
      startRun(h.db, c1);
      setStatus(h.db, c1, "paused");
      const c2 = h.deps.sessions.beginTurn(c.sessionId).runId;
      await runGraph(h.db, c2, loopManifest(), {
        mode: "build",
        projectRoot: h.root,
        stateDir: h.stateDir,
        provider: plain(),
        profile,
      });
      startRun(h.db, "child-of-c1", { parentRunId: c1 });

      const deps = restart(h.deps);
      recoverSessions(deps);
      expect(statusOf(h.db, a.sessionId)).toBe("paused");
      expect(deps.sessions.get(a.sessionId)?.turn?.pendingAsk?.kind).toBe("ask_user");
      expect(statusOf(h.db, a1)).toBe("interrupted");
      expect(statusOf(h.db, a2)).toBe("interrupted");
      expect(statusOf(h.db, a3)).toBe("paused");

      expect(statusOf(h.db, b1)).toBe("paused");
      expect(statusOf(h.db, b2)).toBe("succeeded");
      expect(statusOf(h.db, c1)).toBe("paused");
      expect(statusOf(h.db, c2)).toBe("succeeded");
    } finally {
      h.db.close();
    }
  });

  test("a failing sweep logs for that session and recovery still continues for the others", () => {
    const h = scratch("rt9-wait-fail-");
    const errors: string[] = [];
    const origError = console.error;
    try {
      const bad = h.deps.sessions.create({ projectRoot: h.root, mode: "build" });
      const badOld = h.deps.sessions.beginTurn(bad.sessionId).runId;
      startRun(h.db, badOld);
      setStatus(h.db, badOld, "paused");
      const badLatest = h.deps.sessions.beginTurn(bad.sessionId).runId;
      startRun(h.db, badLatest);
      setStatus(h.db, badLatest, "succeeded");

      const good = h.deps.sessions.create({ projectRoot: h.root, mode: "build" });
      const goodOld = h.deps.sessions.beginTurn(good.sessionId).runId;
      startRun(h.db, goodOld);
      setStatus(h.db, goodOld, "running");
      const goodLatest = h.deps.sessions.beginTurn(good.sessionId).runId;
      startRun(h.db, goodLatest);
      setStatus(h.db, goodLatest, "succeeded");

      const query = h.db.query.bind(h.db);
      (h.db as { query: typeof h.db.query }).query = ((sql: string) => {
        if (sql.includes("parent_run_id")) throw new Error("sweep failed");
        return query(sql);
      }) as typeof h.db.query;
      console.error = (...args: unknown[]) => {
        errors.push(args.map(String).join(" "));
      };
      const deps = restart(h.deps);
      expect(() => recoverSessions(deps)).not.toThrow();
      expect(statusOf(h.db, badOld)).toBe("paused");
      expect(statusOf(h.db, goodOld)).toBe("interrupted");
      const line = errors.find((e) => e.includes(bad.sessionId));
      expect(line).toBe(`session recovery failed for ${bad.sessionId}: sweep failed`);
    } finally {
      console.error = origError;
      h.db.close();
    }
  });
});
