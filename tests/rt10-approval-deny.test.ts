import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { respondApproval } from "../src/daemon/sessions/approvals.ts";
import { recoverSessions } from "../src/daemon/sessions/recovery.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const dirs: string[] = [];
const prevCfg = process.env.KOICHI_USER_CONFIG;
afterAll(() => {
  if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = prevCfg;
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function ctx(kind: "human" | "agent"): ConnectionContext {
  return {
    connectionId: `conn-${kind}`,
    closed: false,
    client: { clientId: kind, name: kind, kind, scopes: ["read", "operate", "approve"], projects: [] },
    channel: "pipe",
    bufferedBytes: () => 0,
    sendNotification() {},
    close() {},
  } as unknown as ConnectionContext;
}

function scratch(prefix: string) {
  const base = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(base);
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  const sessions = new SessionStore(db);
  const deps: SessionDeps = {
    db,
    sessions,
    fanout: new Fanout({ db, sessions }),
    stateDir,
    catalog: defaultCatalog(),
  };
  return { base, root, stateDir, db, sessions, deps };
}

function loopManifest(): GraphManifestSpec {
  return {
    id: "rt10-wait-loop",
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

async function recoveredPausedAsk(prefix: string) {
  const h = scratch(prefix);
  const rec = h.sessions.create({ projectRoot: h.root, mode: "build", model: "bad/model" });
  const { runId } = h.sessions.beginTurn(rec.sessionId);
  const marker = join(h.root, "nope.txt");
  const provider = createStubProvider(() =>
    stubTurn({
      text: "need approval",
      calls: [{ name: "run_cmd", args: { command: `powershell -NoProfile -c "Set-Content -LiteralPath '${marker}' -Value x"` } }],
    }),
  );
  const out = await runGraph(h.db, runId, loopManifest(), { mode: "build", projectRoot: h.root, stateDir: h.stateDir, provider, profile });
  expect(out.status).toBe("paused");

  const sessions = new SessionStore(h.db);
  const deps: SessionDeps = { ...h.deps, sessions, fanout: new Fanout({ db: h.db, sessions }) };
  const origErr = console.error;
  console.error = () => {};
  try {
    recoverSessions(deps);
  } finally {
    console.error = origErr;
  }
  const turn = deps.sessions.get(rec.sessionId)!.turn!;
  expect(turn.needsExecBase).toBe(true);
  return { ...h, deps, sessionId: rec.sessionId, ask: turn.pendingAsk! };
}

describe("rt10 approval recovery with broken model config", () => {
  test("human can deny a recovered paused tool approval when model config is broken (#456)", async () => {
    const h = await recoveredPausedAsk("rt10-deny-broken-");
    try {
      await expect(
        respondApproval(
          h.deps,
          { sessionId: h.sessionId, askId: h.ask.askId, argHash: h.ask.argHash, decision: "deny", reason: "stop" },
          ctx("human"),
        ),
      ).resolves.toEqual({ accepted: true });
    } finally {
      h.db.close();
    }
  });

  test("allow still needs the exec base and fails on broken model config", async () => {
    const h = await recoveredPausedAsk("rt10-allow-broken-");
    try {
      await expect(
        respondApproval(
          h.deps,
          { sessionId: h.sessionId, askId: h.ask.askId, argHash: h.ask.argHash, decision: "once" },
          ctx("human"),
        ),
      ).rejects.toThrow();
      expect(h.deps.sessions.get(h.sessionId)!.answeredAsks.has(h.ask.askId)).toBe(false);
      expect(h.deps.sessions.get(h.sessionId)!.turn?.pendingAsk?.askId).toBe(h.ask.askId);
    } finally {
      h.db.close();
    }
  });

  test("non-human refusal of a human-only ask is decided before the exec base check", async () => {
    const h = await recoveredPausedAsk("rt10-human-only-broken-");
    try {
      h.deps.sessions.get(h.sessionId)!.turn!.pendingAsk!.askScope = "always_ask_class";
      let caught: unknown;
      try {
        await respondApproval(
          h.deps,
          { sessionId: h.sessionId, askId: h.ask.askId, argHash: h.ask.argHash, decision: "once" },
          ctx("agent"),
        );
      } catch (e) {
        caught = e;
      }
      expect((caught as { code?: number }).code).toBe(ERROR_CODES.forbidden_scope);
      expect(h.deps.sessions.get(h.sessionId)!.answeredAsks.has(h.ask.askId)).toBe(false);
    } finally {
      h.db.close();
    }
  });
});
