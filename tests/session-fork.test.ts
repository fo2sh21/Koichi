import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { buildHandoverSeed } from "../src/core/handover.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { forkSession } from "../src/daemon/sessions/fork.ts";
import { readGraphSwitch, setGraphSwitch } from "../src/daemon/sessions/graph-switch.ts";
import { runRewind } from "../src/daemon/sessions/rewind-command.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import type { Scope } from "../src/protocol/common.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { sha256Hex, writeManifest } from "../src/core/state-dir.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function ctx(scopes: Scope[]): ConnectionContext {
  return {
    connectionId: "c1",
    closed: false,
    client: { clientId: "cli-1", name: "t", kind: "human", scopes, projects: [] },
    channel: "pipe",
    bufferedBytes: () => 0,
    sendNotification: () => {},
    close: () => {},
  } as unknown as ConnectionContext;
}

async function write(db: SessionDeps["db"], runId: string, root: string, stateDir: string, rel: string, content: string) {
  const abs = join(root, rel);
  const out = await writeFileTool.run({ path: rel, content }, { projectRoot: root, abs, stateDir });
  appendEvent(
    db,
    runId,
    "tool.result",
    {
      tool: "write_file",
      ok: true,
      effectClass: "file_write",
      reversibility: "reversible",
      targetHash: hashCanonicalPath(abs),
      targetManifestRef: writeManifest(stateDir, { abs }),
      output: { ...(out as Record<string, unknown>), postSha256: sha256Hex(readFileSync(abs)) },
    },
    { actor: "tool" },
  );
}

async function setup(name: string, mode: "build" | "auto" = "build") {
  const base = mkdtempSync(join(tmpdir(), `lma-fork-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  writeFileSync(join(root, "a.txt"), "v0");
  const db = openLog(":memory:");
  const sessions = new SessionStore(db);
  const src = sessions.create({ projectRoot: root, mode, title: "Src" });
  const t1 = sessions.beginTurn(src.sessionId).runId;
  startRun(db, t1);
  appendTranscript(db, t1, [{ source: "user", item: { kind: "user_text", text: "first" } }]);
  appendEvent(db, t1, "model.turn", { text: "ok" }, { actor: "model", tokensIn: 1234 });
  const t2 = sessions.beginTurn(src.sessionId).runId;
  startRun(db, t2);
  const c = createCheckpoint(db, t2, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });
  appendTranscript(db, t2, [{ source: "user", item: { kind: "user_text", text: "second" } }]);
  await write(db, t2, root, stateDir, "a.txt", "v1");
  const deps = { catalog: defaultCatalog(), db, sessions, stateDir } as unknown as SessionDeps;
  return { db, root, sessions, deps, src: src.sessionId, t2, id: String(c.checkpointId) };
}

describe("sessions.fork", () => {
  test("conversation fork starts with no authority, keeps files, and hands over up to the cut", async () => {
    const s = await setup("conv");
    try {
      const rec = s.sessions.get(s.src)!;
      rec.sessionAllows.set("run_cmd", {} as never);
      rec.envelopeRun = s.t2;
      const out = (await forkSession(s.deps, ctx(["read", "operate"]), { sessionId: s.src, checkpointId: s.id, mode: "conversation" })) as {
        session: { sessionId: string; title: string };
        carriedTokens: number;
      };
      expect(out.session.title).toBe("Src (fork)");
      expect(out.carriedTokens).toBe(1234);
      expect(readFileSync(join(s.root, "a.txt"), "utf8")).toBe("v1");
      const fork = s.sessions.get(out.session.sessionId)!;
      expect(fork.sessionAllows.size).toBe(0);
      expect(fork.sessionGrants.length).toBe(0);
      expect(fork.envelopeRun ?? null).toBeNull();
      const forked = readRun(s.db, out.session.sessionId).filter((e) => e.kind === "session.forked");
      expect(forked.length).toBe(1);
      const cut = (JSON.parse(forked[0]!.payload) as { cutSeq: number }).cutSeq;
      const next = s.sessions.beginTurn(out.session.sessionId);
      expect(next.previousRunId).toBe(s.t2);
      expect(next.handoverUntilSeq).toBe(cut);
      const srcNext = s.sessions.beginTurn(s.src);
      expect(srcNext.previousRunId).toBe(s.t2);
      expect(srcNext.handoverUntilSeq).toBeUndefined();
    } finally {
      s.db.close();
    }
  });

  test("a fork keeps the source session's /graph switch", async () => {
    const s = await setup("graph");
    try {
      setGraphSwitch(s.db, s.src, true);
      const out = (await forkSession(s.deps, ctx(["read", "operate"]), { sessionId: s.src, checkpointId: s.id, mode: "conversation" })) as { session: { sessionId: string } };
      expect(readGraphSwitch(s.db, out.session.sessionId)).toBe(true);
    } finally {
      s.db.close();
    }
  });

  test("both-mode fork restores files and the source can still rewind without a false external-edit block", async () => {
    const s = await setup("both");
    try {
      await forkSession(s.deps, ctx(["read", "operate"]), { sessionId: s.src, checkpointId: s.id });
      expect(readFileSync(join(s.root, "a.txt"), "utf8")).toBe("v0");
      expect(readRun(s.db, s.src).some((e) => e.kind === "session.rewound")).toBe(false);
      const out = await runRewind(s.deps, s.src, s.id);
      expect(out).toContain("Rewound to checkpoint");
    } finally {
      s.db.close();
    }
  });

  test("forking an auto session needs approve scope", async () => {
    const s = await setup("auto", "auto");
    try {
      await expect(forkSession(s.deps, ctx(["read", "operate"]), { sessionId: s.src, checkpointId: s.id, mode: "conversation" })).rejects.toThrow(
        /approve/,
      );
      const out = (await forkSession(s.deps, ctx(["read", "operate", "approve"]), {
        sessionId: s.src,
        checkpointId: s.id,
        mode: "conversation",
      })) as { session: { mode: string } };
      expect(out.session.mode).toBe("auto");
    } finally {
      s.db.close();
    }
  });

  test("C5: a write by the fork trips the source's rewind as an external edit, and the reverse", async () => {
    const s = await setup("c5");
    try {
      const out = (await forkSession(s.deps, ctx(["read", "operate"]), { sessionId: s.src, checkpointId: s.id, mode: "conversation" })) as {
        session: { sessionId: string };
      };
      const fork = out.session.sessionId;
      const f1 = s.sessions.beginTurn(fork).runId;
      startRun(s.db, f1);
      const fc = createCheckpoint(s.db, f1, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: s.root, stateDir: s.deps.stateDir });
      await write(s.db, f1, s.root, s.deps.stateDir, "a.txt", "fork bytes");
      await expect(runRewind(s.deps, s.src, s.id)).rejects.toThrow(/changed outside the agent/);
      expect(readFileSync(join(s.root, "a.txt"), "utf8")).toBe("fork bytes");
      const t3 = s.sessions.beginTurn(s.src).runId;
      startRun(s.db, t3);
      await write(s.db, t3, s.root, s.deps.stateDir, "a.txt", "source bytes");
      await expect(runRewind(s.deps, fork, String(fc.checkpointId))).rejects.toThrow(/changed outside the agent/);
      expect(readFileSync(join(s.root, "a.txt"), "utf8")).toBe("source bytes");
    } finally {
      s.db.close();
    }
  });

  test("toolsets approved before the cut are carried into the fork's handover", async () => {
    const s = await setup("toolsets");
    try {
      appendEvent(s.db, s.t2, "toolset.swapped", { toolsets: ["web"] }, { actor: "kernel" });
      const c = createCheckpoint(s.db, s.t2, { registry: defaultRegistry(), label: "mid", projectRoot: s.root, stateDir: s.deps.stateDir });
      appendEvent(s.db, s.t2, "toolset.swapped", { toolsets: ["late"] }, { actor: "kernel" });
      const out = (await forkSession(s.deps, ctx(["read", "operate"]), {
        sessionId: s.src,
        checkpointId: String(c.checkpointId),
        mode: "conversation",
      })) as { session: { sessionId: string } };
      const next = s.sessions.beginTurn(out.session.sessionId);
      const seed = buildHandoverSeed(s.db, next.previousRunId!, next.handoverUntilSeq);
      expect(seed.activeToolsets).toEqual(["web"]);
    } finally {
      s.db.close();
    }
  });
});
