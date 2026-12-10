import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { runLedgerCommand } from "../src/daemon/sessions/ledger-commands.ts";
import { ledgerConfirm } from "../src/daemon/sessions/ledger-methods.ts";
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

function scratch() {
  const base = mkdtempSync(join(tmpdir(), "ledger-gate-session-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function manifest(id: string): GraphManifestSpec {
  return {
    id,
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    planEnvelope: { allowedTools: ["write_file", "run_cmd"], maxEffectClass: "process_spawn", allowOutsideRoot: false },
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "process_spawn", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

function rows(db: ReturnType<typeof openLog>, runId: string, kind: string) {
  return db.query("SELECT kind, actor, payload FROM events WHERE run_id = ? AND kind = ?").all(runId, kind) as {
    kind: string;
    actor: string;
    payload: string;
  }[];
}

function graphOpts(root: string, stateDir: string, provider: ReturnType<typeof createStubProvider>) {
  return {
    mode: "build" as const,
    projectRoot: root,
    stateDir,
    provider,
    profile: { ...OPENCODE_GO, passBack: "none" as const, instructionFiles: "off" as const },
    approvePlan: true as const,
  };
}

describe("ledger gateway at daemon session level", () => {
  test("confirmed npm rule blocks run_cmd at the gateway", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      const sessions = new SessionStore(db);
      const sid = sessions.create({ projectRoot: root, mode: "build", title: "S1" }).sessionId;
      const turn = sessions.beginTurn(sid);
      runLedgerCommand(db, sid, "rule", "Never run npm or npx here.");
      ledgerConfirm({ db, sessions, stateDir } as unknown as SessionDeps, { sessionId: sid, id: "c1" });
      const provider = createStubProvider([
        stubTurn({ calls: [{ name: "run_cmd", args: { command: "npm --version" } }] }),
        stubTurn({ text: "ok" }),
      ]);
      await runGraph(db, turn.runId, manifest(turn.runId), graphOpts(root, stateDir, provider));
      const blocked = rows(db, turn.runId, "constraint.blocked");
      expect(blocked).toHaveLength(1);
      expect(blocked[0]!.actor).toBe("kernel");
      const payload = JSON.parse(blocked[0]!.payload) as { ruleId: string; tool: string };
      expect(payload.ruleId).toBe("c1");
      expect(payload.tool).toBe("run_cmd");
      const denied = rows(db, turn.runId, "tool.denied");
      expect(denied.length).toBeGreaterThan(0);
      expect(denied.some((r) => (JSON.parse(r.payload) as { reason: string }).reason.includes("c1"))).toBe(true);
      expect(provider.requests.length).toBeGreaterThan(1);
      expect(JSON.stringify(provider.requests[1])).toContain("blocked by confirmed rule c1");
      const approved = rows(db, turn.runId, "tool.approved");
      expect(approved.filter((r) => (JSON.parse(r.payload) as { tool?: string }).tool === "run_cmd")).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("confirmed legacy path rule blocks the write and leaves no file", async () => {
    const { root, stateDir } = scratch();
    mkdirSync(join(root, "src", "legacy"), { recursive: true });
    const db = openLog(":memory:");
    try {
      const sessions = new SessionStore(db);
      const sid = sessions.create({ projectRoot: root, mode: "build", title: "S2" }).sessionId;
      const turn = sessions.beginTurn(sid);
      runLedgerCommand(db, sid, "rule", "Never edit anything under src/legacy/.");
      ledgerConfirm({ db, sessions, stateDir } as unknown as SessionDeps, { sessionId: sid, id: "c1" });
      const provider = createStubProvider([
        stubTurn({ calls: [{ name: "write_file", args: { path: "src/legacy/a.ts", content: "export {};\n" } }] }),
        stubTurn({ text: "ok" }),
      ]);
      await runGraph(db, turn.runId, manifest(turn.runId), graphOpts(root, stateDir, provider));
      const blocked = rows(db, turn.runId, "constraint.blocked");
      expect(blocked).toHaveLength(1);
      expect(JSON.parse(blocked[0]!.payload) as unknown).toMatchObject({ ruleId: "c1", tool: "write_file" });
      const denied = rows(db, turn.runId, "tool.denied");
      expect(denied.some((r) => (JSON.parse(r.payload) as { reason: string }).reason.includes("c1"))).toBe(true);
      expect(existsSync(join(root, "src", "legacy", "a.ts"))).toBe(false);
    } finally {
      db.close();
    }
  });

  test("unconfirmed legacy rule lets the same write through", async () => {
    const { root, stateDir } = scratch();
    mkdirSync(join(root, "src", "legacy"), { recursive: true });
    const db = openLog(":memory:");
    try {
      const sessions = new SessionStore(db);
      const sid = sessions.create({ projectRoot: root, mode: "build", title: "S3" }).sessionId;
      const turn = sessions.beginTurn(sid);
      runLedgerCommand(db, sid, "rule", "Never edit anything under src/legacy/.");
      const provider = createStubProvider([
        stubTurn({ calls: [{ name: "write_file", args: { path: "src/legacy/a.ts", content: "export {};\n" } }] }),
        stubTurn({ text: "ok" }),
      ]);
      await runGraph(db, turn.runId, manifest(turn.runId), graphOpts(root, stateDir, provider));
      expect(rows(db, turn.runId, "constraint.blocked")).toHaveLength(0);
      const target = join(root, "src", "legacy", "a.ts");
      expect(existsSync(target)).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("export {};\n");
    } finally {
      db.close();
    }
  });

  test("confirmed npm rule leaves bun alone", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      const sessions = new SessionStore(db);
      const sid = sessions.create({ projectRoot: root, mode: "build", title: "S4" }).sessionId;
      const turn = sessions.beginTurn(sid);
      runLedgerCommand(db, sid, "rule", "Never run npm or npx here.");
      ledgerConfirm({ db, sessions, stateDir } as unknown as SessionDeps, { sessionId: sid, id: "c1" });
      const provider = createStubProvider([
        stubTurn({ calls: [{ name: "run_cmd", args: { command: "bun --version" } }] }),
        stubTurn({ text: "ok" }),
      ]);
      await runGraph(db, turn.runId, manifest(turn.runId), graphOpts(root, stateDir, provider));
      expect(rows(db, turn.runId, "constraint.blocked")).toHaveLength(0);
      const approved = rows(db, turn.runId, "tool.approved");
      expect(approved.filter((r) => (JSON.parse(r.payload) as { tool?: string }).tool === "run_cmd")).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
