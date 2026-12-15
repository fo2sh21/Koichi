import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEDGER_HEADING } from "../src/context/ledger/ledger.ts";
import { addLedgerEntry, readLedger } from "../src/context/ledger/store.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { forkSession } from "../src/daemon/sessions/fork.ts";
import { runLedgerCommand } from "../src/daemon/sessions/ledger-commands.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const ctx = {
  connectionId: "c1",
  closed: false,
  client: { clientId: "cli-1", name: "t", kind: "human", scopes: ["read", "operate"], projects: [] },
  channel: "pipe",
  bufferedBytes: () => 0,
  sendNotification: () => {},
  close: () => {},
} as unknown as ConnectionContext;

const manifest = (id: string): GraphManifestSpec => ({
  id,
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", prompt: "Carry on.", maxIterations: 2, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

describe("sessions.fork carries the ledger", () => {
  test("entries from before the fork point reach the fork's first request; later ones don't", async () => {
    const base = mkdtempSync(join(tmpdir(), "ledger-fork-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    const db = openLog(":memory:");
    try {
      const sessions = new SessionStore(db);
      const src = sessions.create({ projectRoot: root, mode: "build", title: "Src" }).sessionId;
      const t1 = sessions.beginTurn(src).runId;
      startRun(db, t1);
      const said = appendTranscript(db, t1, [{ source: "user", item: { kind: "user_text", text: "Never push to main. Use 15 minute tokens." } }]).event.seq;
      addLedgerEntry(db, t1, { runId: t1 }, { kind: "rule", text: "Never push to main.", source: "user_message", seq: said });
      runLedgerCommand(db, src, "rule", "never touch the drift evals");
      runLedgerCommand(db, src, "decide", "retired before the fork");
      runLedgerCommand(db, src, "retire", "c3");
      const t2 = sessions.beginTurn(src).runId;
      startRun(db, t2);
      appendEvent(db, t2, "session.handover", { fromRunId: t1 }, { actor: "kernel" });
      const c = createCheckpoint(db, t2, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });
      addLedgerEntry(db, t2, { runId: t2 }, { kind: "decision", text: "Use 15 minute tokens.", source: "note_decision", seq: said, topic: "tokens" });
      appendTranscript(db, t2, [{ source: "user", item: { kind: "user_text", text: "Never deploy on Friday." } }]);
      addLedgerEntry(db, t2, { runId: t2 }, { kind: "rule", text: "Never deploy on Friday.", source: "user_message", seq: 10_000 });
      runLedgerCommand(db, src, "rule", "after the fork point");
      runLedgerCommand(db, src, "retire", "c2");

      const deps = { db, sessions, stateDir } as unknown as SessionDeps;
      const out = (await forkSession(deps, ctx, { sessionId: src, checkpointId: String(c.checkpointId), mode: "conversation" })) as { session: { sessionId: string } };
      const fork = out.session.sessionId;
      const next = sessions.beginTurn(fork);
      const want = ["Never push to main.", "never touch the drift evals", "Use 15 minute tokens."];
      expect(readLedger(db, { runId: next.runId }).active.map((e) => e.text)).toEqual(want);

      const provider = createStubProvider([stubTurn({ text: "done" })]);
      await runGraph(db, next.runId, manifest(next.runId), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
        profile: { ...OPENCODE_GO, passBack: "none" as const, instructionFiles: "off" as const },
        approvePlan: true,
        handover: { fromRunId: next.previousRunId!, untilSeq: next.handoverUntilSeq! },
      });
      const pinned = (provider.requests[0]!.body.messages as { content?: unknown }[])
        .map((m) => (typeof m.content === "string" ? m.content : ""))
        .filter((m) => m.includes(LEDGER_HEADING));
      expect(pinned).toHaveLength(1);
      for (const text of want) expect(pinned[0]).toContain(JSON.stringify(text));
      expect(pinned[0]).not.toContain("Friday");
      expect(pinned[0]).not.toContain("after the fork point");
      expect(pinned[0]).not.toContain("retired before the fork");
    } finally {
      db.close();
    }
  });
});
