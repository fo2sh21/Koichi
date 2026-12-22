import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import type { GraphRunOutcome } from "../src/graph/executor.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { settleTurn, startTurn, type SessionDeps } from "../src/daemon/sessions/turns.ts";
import { createStubProvider, stubTurn, type StubProvider } from "../src/providers/stub.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

interface Setup {
  db: ReturnType<typeof openLog>;
  sessions: SessionStore;
  deps: SessionDeps;
  rec: ReturnType<SessionStore["create"]>;
  base: string;
}

function setup(opts: { model?: string; providerFactory?: () => StubProvider } = {}): Setup {
  const base = mkdtempSync(join(tmpdir(), "rt9-queue-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  const db = openLog(":memory:");
  const sessions = new SessionStore(db);
  const fanout = new Fanout({ db, sessions });
  const deps: SessionDeps = {
    db,
    sessions,
    fanout,
    stateDir,
    catalog: defaultCatalog(),
    ...(opts.providerFactory ? { providerFactory: opts.providerFactory } : {}),
  };
  const rec = sessions.create({ projectRoot: root, mode: "build", ...(opts.model ? { model: opts.model } : {}) });
  return { db, sessions, deps, rec, base };
}

function withConfig(base: string, run: () => void | Promise<void>): Promise<void> | void {
  const prev = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  const restore = () => {
    if (prev === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = prev;
  };
  try {
    const out = run();
    if (out && typeof (out as Promise<void>).finally === "function") return (out as Promise<void>).finally(restore);
    restore();
  } catch (e) {
    restore();
    throw e;
  }
}

function attachTurn(db: Setup["db"], sessions: SessionStore, rec: Setup["rec"]) {
  const begun = sessions.beginTurn(rec.sessionId);
  startRun(db, begun.runId);
  rec.turn = {
    runId: begun.runId,
    controller: new AbortController(),
    phase: "running",
    pendingAsk: null,
    execBase: {} as any,
    settled: Promise.resolve(),
  };
  return begun;
}

const outcome = (runId: string): GraphRunOutcome => ({ runId, status: "succeeded", terminal: true, state: {}, events: [] });

function silenceConsoleError(run: () => void): string[] {
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    run();
  } finally {
    console.error = orig;
  }
  return errors;
}

describe("rt9 startTurn/settleTurn preserve queued messages", () => {
  test("a failed start keeps notes, steers and pending compaction for the next turn", () => {
    const { db, sessions, deps, rec, base } = setup({ model: "nonexistent-provider/nonexistent-model" });
    withConfig(base, () => {
      try {
        appendEvent(db, rec.sessionId, "session.compact_requested", {}, { actor: "user" });
        sessions.get(rec.sessionId);
        rec.btwNotes.push({ text: "Keep migrations.", origin: "human" });
        rec.steerQueue.push({ text: "Check schema first.", origin: "human" });
        expect(rec.pendingCompact).toBe(true);
        expect(() => startTurn(deps, rec.sessionId, "Apply patch.")).toThrow();
        expect(rec.btwNotes).toHaveLength(1);
        expect(rec.steerQueue).toHaveLength(1);
        expect(rec.pendingCompact).toBe(true);
        expect(rec.turn).toBeNull();
      } finally {
        db.close();
      }
    });
  });

  test("a failed settle follow-up keeps the steer queued and reports the error", () => {
    const { db, sessions, deps, rec, base } = setup({ model: "nonexistent-provider/nonexistent-model" });
    withConfig(base, () => {
      try {
        const turn = attachTurn(db, sessions, rec);
        rec.steerQueue.push({ text: "Follow-up.", origin: "human" });
        const errors = silenceConsoleError(() => {
          expect(() => settleTurn(deps, rec, turn.runId, outcome(turn.runId))).not.toThrow();
        });
        expect(rec.turn).toBeNull();
        expect(rec.steerQueue).toHaveLength(1);
        expect(errors.some((line) => line.includes(rec.sessionId))).toBe(true);
      } finally {
        db.close();
      }
    });
  });

  test("a failed logTurnEnded still starts the queued follow-up and reports the original error", async () => {
    const provider = createStubProvider(() => stubTurn({ text: "ok" }));
    const { db, sessions, deps, rec, base } = setup({ providerFactory: () => provider });
    await withConfig(base, async () => {
      try {
        const turn = attachTurn(db, sessions, rec);
        rec.steerQueue.push({ text: "Follow-up.", origin: "human" });
        deps.fanout.subscriberCount = () => {
          throw new Error("fanout transient error");
        };
        expect(() => settleTurn(deps, rec, turn.runId, outcome(turn.runId))).toThrow("fanout transient error");
        expect(rec.steerQueue).toHaveLength(0);
        expect(rec.turn).not.toBeNull();
        expect(rec.turn!.runId).not.toBe(turn.runId);
        await rec.turn!.settled;
      } finally {
        db.close();
      }
    });
  });

  test("a successful turn drains notes and steers once with the same prompt parts", async () => {
    const provider = createStubProvider(() => stubTurn({ text: "ok" }));
    const { db, sessions, deps, rec } = setup({ providerFactory: () => provider });
    try {
      rec.btwNotes.push({ text: "Note one.", origin: "human" });
      rec.steerQueue.push({ text: "Steer one.", origin: "agent" });
      const runId = startTurn(deps, rec.sessionId, "Do the work.");
      expect(runId).not.toBeNull();
      expect(rec.btwNotes).toHaveLength(0);
      expect(rec.steerQueue).toHaveLength(0);
      expect(rec.turn!.execBase.promptParts!.map((p) => p.text)).toEqual([
        "<btw>\nNote one.\n</btw>",
        "Steer one.",
        "Do the work.",
      ]);
      expect(rec.turn!.execBase.promptParts!.map((p) => p.origin)).toEqual(["human", "agent", "human"]);
      await rec.turn!.settled;
      expect(rec.turn).toBeNull();
    } finally {
      db.close();
    }
  });
});
