import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { startTurn, type SessionDeps } from "../src/daemon/sessions/turns.ts";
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
}

function setup(providerFactory?: () => StubProvider): Setup {
  const base = mkdtempSync(join(tmpdir(), "rt10-run-setup-"));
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
    ...(providerFactory ? { providerFactory } : {}),
  };
  const rec = sessions.create({ projectRoot: root, mode: "build" });
  return { db, sessions, deps, rec };
}

describe("rt10 run setup restore and handover", () => {
  test("failure before plan.state restores notes, steers, compact flag and own message once", async () => {
    const provider = createStubProvider(() => stubTurn({ text: "ok" }));
    const { db, sessions, deps, rec } = setup(() => provider);
    try {
      appendEvent(db, rec.sessionId, "session.compact_requested", {}, { actor: "user" });
      sessions.get(rec.sessionId);
      rec.btwNotes.push({ text: "Saved note", origin: "human" });
      rec.steerQueue.push({ text: "Saved steer", origin: "agent" });
      expect(rec.pendingCompact).toBe(true);

      const failedRunId = startTurn(deps, rec.sessionId, "Main prompt", "agent");
      expect(failedRunId).not.toBeNull();
      expect(rec.btwNotes).toHaveLength(0);
      expect(rec.steerQueue).toHaveLength(0);
      expect(rec.pendingCompact).toBe(false);
      expect(rec.turn!.execBase.promptParts!.map((p) => p.text)).toEqual([
        "<btw>\nSaved note\n</btw>",
        "Saved steer",
        "Main prompt",
      ]);
      const settled = rec.turn!.settled;

      rec.btwNotes.push({ text: "Meanwhile note", origin: "human" });
      rec.steerQueue.push({ text: "Meanwhile steer", origin: "human" });

      const origTransaction = db.transaction.bind(db);
      let failOnce = true;
      (db as { transaction: typeof db.transaction }).transaction = ((fn: (...args: unknown[]) => unknown) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("setup failed before plan.state");
        }
        return origTransaction(fn);
      }) as typeof db.transaction;

      await settled;

      expect(rec.turn).toBeNull();
      expect(readRun(db, failedRunId!).some((e) => e.kind === "plan.state")).toBe(false);
      expect(provider.requests).toHaveLength(0);
      expect(rec.btwNotes.map((n) => n.text)).toEqual(["Saved note", "Meanwhile note"]);
      expect(rec.steerQueue.map((s) => s.text)).toEqual(["Saved steer", "Meanwhile steer", "Main prompt"]);
      expect(rec.steerQueue.map((s) => s.origin)).toEqual(["agent", "human", "agent"]);
      expect(rec.pendingCompact).toBe(true);
      expect(sessions.get(rec.sessionId)!.pendingCompact).toBe(true);

      startTurn(deps, rec.sessionId, "Second prompt");
      expect(rec.turn!.execBase.forceCompaction).toBe(true);
      expect(rec.turn!.execBase.promptParts!.map((p) => p.text)).toEqual([
        "<btw>\nSaved note\n</btw>",
        "<btw>\nMeanwhile note\n</btw>",
        "Saved steer",
        "Meanwhile steer",
        "Main prompt",
        "Second prompt",
      ]);
      expect(rec.turn!.execBase.promptParts!.map((p) => p.origin)).toEqual([
        "human",
        "human",
        "agent",
        "human",
        "agent",
        "human",
      ]);
      await rec.turn!.settled;
      expect(rec.turn).toBeNull();
      expect(rec.btwNotes).toHaveLength(0);
      expect(rec.steerQueue).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("failure after plan.state restores nothing", async () => {
    const provider: StubProvider = {
      id: "stub-fail",
      capabilities: createStubProvider(() => stubTurn({ text: "ok" })).capabilities,
      requests: [],
      async *send() {
        throw new Error("provider failed after setup");
      },
    };
    const { db, sessions, deps, rec } = setup(() => provider);
    try {
      appendEvent(db, rec.sessionId, "session.compact_requested", {}, { actor: "user" });
      sessions.get(rec.sessionId);
      rec.btwNotes.push({ text: "Do not restore note", origin: "human" });
      rec.steerQueue.push({ text: "Do not restore steer", origin: "human" });
      const runId = startTurn(deps, rec.sessionId, "Main prompt");
      await rec.turn!.settled;

      expect(readRun(db, runId!).some((e) => e.kind === "plan.state")).toBe(true);
      expect(rec.btwNotes).toHaveLength(0);
      expect(rec.steerQueue).toHaveLength(0);
      expect(sessions.get(rec.sessionId)!.pendingCompact).toBe(false);
    } finally {
      db.close();
    }
  });

  test("a turn after a dead run still carries over the earlier conversation", async () => {
    const provider = createStubProvider(() => stubTurn({ text: "answer" }));
    const { db, sessions, deps, rec } = setup(() => provider);
    try {
      const firstRun = startTurn(deps, rec.sessionId, "First prompt");
      await rec.turn!.settled;
      expect(rec.turn).toBeNull();

      const dead = sessions.beginTurn(rec.sessionId);
      startRun(db, dead.runId);

      const secondRun = startTurn(deps, rec.sessionId, "Second prompt");
      await rec.turn!.settled;
      expect(rec.turn).toBeNull();

      const handover = readRun(db, secondRun!).find((e) => e.kind === "session.handover");
      expect(handover).toBeDefined();
      const payload = JSON.parse(handover!.payload) as { fromRunId?: string };
      expect(payload.fromRunId).toBe(firstRun!);
    } finally {
      db.close();
    }
  });

  for (const window of ["before setup", "after setup"] as const) {
    test(`a turn that dies ${window} reaches the model once, and is not repeated later`, async () => {
      let sends = 0;
      const good = createStubProvider(() => stubTurn({ text: "answer" }));
      const provider: StubProvider = {
        ...good,
        async *send(req, signal) {
          sends++;
          if (window === "after setup" && sends === 1) {
            yield { type: "error", kind: "auth", message: "401", fallbackEligible: false, attempts: 1 };
            return;
          }
          yield* good.send(req, signal);
        },
      };
      const { db, sessions, deps, rec: created } = setup(() => provider);
      const rec = sessions.create({ projectRoot: created.projectRoot, mode: "auto" });
      try {
        rec.btwNotes.push({ text: "NOTE-1", origin: "human" });
        rec.steerQueue.push({ text: "STEER-1", origin: "human" });
        startTurn(deps, rec.sessionId, "PROMPT-1");
        const settled = rec.turn!.settled;
        if (window === "before setup") {
          const orig = db.transaction.bind(db);
          (db as { transaction: typeof db.transaction }).transaction = (() => {
            (db as { transaction: typeof db.transaction }).transaction = orig;
            throw new Error("setup failed");
          }) as typeof db.transaction;
        }
        await settled;
        expect(good.requests).toHaveLength(0);

        for (const text of ["PROMPT-2", "PROMPT-3"]) {
          startTurn(deps, rec.sessionId, text);
          await rec.turn!.settled;
          const wire = JSON.stringify(good.requests.at(-1));
          for (const mark of ["NOTE-1", "STEER-1", "PROMPT-1", text]) {
            expect(wire.split(mark).length - 1, `${mark} in the ${text} request`).toBe(1);
          }
        }
      } finally {
        db.close();
      }
    });
  }
});
