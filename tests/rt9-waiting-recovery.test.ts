import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { respondApproval, respondAskUser } from "../src/daemon/sessions/approvals.ts";
import { recoverSessions } from "../src/daemon/sessions/recovery.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn, type StubProvider } from "../src/providers/stub.ts";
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

async function addPausedAsk(
  h: ReturnType<typeof scratch>,
  model: string,
  tool: "ask_user" | "run_cmd",
): Promise<{ sessionId: string; runId: string; provider: StubProvider }> {
  const rec = h.deps.sessions.create({ projectRoot: h.root, mode: "build", model });
  const { runId } = h.deps.sessions.beginTurn(rec.sessionId);
  const marker = join(h.root, "approved-once.txt");
  const call =
    tool === "ask_user"
      ? { name: "ask_user", args: { question: "Which option?", options: ["A", "B"], why: "need a decision" } }
      : {
          name: "run_cmd",
          args: { command: `powershell -NoProfile -c "Set-Content -LiteralPath '${marker}' -Value done -NoNewline"` },
        };
  const provider = createStubProvider((_req, turn) => (turn === 0 ? stubTurn({ text: "asking", calls: [call] }) : stubTurn({ text: "finished" })));
  const out = await runGraph(h.db, runId, loopManifest(), {
    mode: "build",
    projectRoot: h.root,
    stateDir: h.stateDir,
    provider,
    profile,
  });
  expect(out.status).toBe("paused");
  return { sessionId: rec.sessionId, runId, provider };
}

function connection(): ConnectionContext {
  return {
    connectionId: "rec-test-conn",
    closed: false,
    client: null,
    channel: "pipe",
    bufferedBytes: () => 0,
    sendNotification() {},
    close() {},
  };
}

function statusOf(db: ReturnType<typeof openLog>, runId: string): string {
  return (db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string }).status;
}

describe("rt9 paused recovery waits for a usable exec base", () => {
  test("ask_user question stays visible with a bad model, recovery warns with the cause, and the same answer works once fixed", async () => {
    const h = scratch("rt9-wait-ask-");
    try {
      const { sessionId, runId, provider } = await addPausedAsk(h, "bad/model", "ask_user");
      const deps = restart(h.deps);
      const errors: string[] = [];
      const origError = console.error;
      console.error = (...args: unknown[]) => {
        errors.push(args.map(String).join(" "));
      };
      try {
        recoverSessions(deps);
      } finally {
        console.error = origError;
      }
      const rec = deps.sessions.get(sessionId)!;
      expect(rec.turn?.phase).toBe("waiting");
      expect(rec.turn?.pendingAsk?.kind).toBe("ask_user");
      expect(statusOf(h.db, runId)).toBe("paused");
      const warnings = errors.filter((line) => line.includes(sessionId));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toBe(`session recovery failed for ${sessionId}: unknown provider "bad": not built in and not defined under providers`);
      const askId = rec.turn!.pendingAsk!.askId;

      await expect(respondAskUser(deps, { sessionId, askId, answer: "B" }, connection())).rejects.toThrow(/unknown provider "bad"/);
      expect(readRun(h.db, runId).filter((e) => e.kind === "approval.answered")).toHaveLength(0);
      expect(rec.answeredAsks.has(askId)).toBe(false);
      expect(rec.turn?.phase).toBe("waiting");
      expect(rec.turn?.pendingAsk?.askId).toBe(askId);

      deps.sessions.setModel(sessionId, "");
      deps.providerFactory = () => provider;
      await expect(respondAskUser(deps, { sessionId, askId, answer: "B" }, connection())).resolves.toEqual({ accepted: true });
      const settled = deps.sessions.get(sessionId)?.turn?.settled;
      expect(settled).toBeDefined();
      await settled;
      expect(statusOf(h.db, runId)).toBe("succeeded");
      expect(deps.sessions.get(sessionId)?.turn).toBeNull();
      expect(readRun(h.db, runId).some((e) => e.kind === "approval.answered")).toBe(true);
    } finally {
      h.db.close();
    }
  });

  test("tool approval does not log a rejection when the exec base is still bad, then resumes once fixed", async () => {
    const h = scratch("rt9-wait-approval-");
    try {
      const { sessionId, runId, provider } = await addPausedAsk(h, "bad/model", "run_cmd");
      const deps = restart(h.deps);
      recoverSessions(deps);
      const rec = deps.sessions.get(sessionId)!;
      expect(rec.turn?.phase).toBe("waiting");
      const ask = rec.turn!.pendingAsk!;
      expect(ask.kind).toBe("tool");
      expect(ask.argHash).toMatch(/^[0-9a-f]{64}$/);

      await expect(
        respondApproval(deps, { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "once" }, connection()),
      ).rejects.toThrow(/unknown provider "bad"/);
      expect(readRun(h.db, runId).filter((e) => e.kind === "approval.answered")).toHaveLength(0);
      expect(rec.answeredAsks.has(ask.askId)).toBe(false);
      expect(rec.turn?.pendingAsk?.askId).toBe(ask.askId);
      expect(statusOf(h.db, runId)).toBe("paused");

      deps.sessions.setModel(sessionId, "");
      deps.providerFactory = () => provider;
      await expect(
        respondApproval(deps, { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "once" }, connection()),
      ).resolves.toEqual({ accepted: true });
      const settled = deps.sessions.get(sessionId)?.turn?.settled;
      expect(settled).toBeDefined();
      await settled;
      expect(statusOf(h.db, runId)).toBe("succeeded");
      expect(deps.sessions.get(sessionId)?.turn).toBeNull();
      const marker = join(h.root, "approved-once.txt");
      expect(existsSync(marker)).toBe(true);
      expect(readFileSync(marker, "utf8")).toBe("done");
    } finally {
      h.db.close();
    }
  }, 20000);
});
