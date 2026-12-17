import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { checkpointDiff, checkpointPin, rewindList } from "../src/daemon/sessions/checkpoint-methods.ts";
import { runRewind } from "../src/daemon/sessions/rewind-command.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { RewindListResult } from "../src/protocol/files.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { sha256Hex, writeManifest } from "../src/core/state-dir.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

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

async function setup() {
  const base = mkdtempSync(join(tmpdir(), "lma-timeline-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  writeFileSync(join(root, "a.txt"), "v0");
  const db = openLog(":memory:");
  const sessions = new SessionStore(db);
  const src = sessions.create({ projectRoot: root, mode: "build" }).sessionId;
  const t1 = sessions.beginTurn(src).runId;
  startRun(db, t1);
  const c = createCheckpoint(db, t1, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });
  appendTranscript(db, t1, [{ source: "user", item: { kind: "user_text", text: "make a.txt say v1" } }]);
  await write(db, t1, root, stateDir, "a.txt", "v1");
  createCheckpoint(db, t1, { registry: defaultRegistry(), label: "after-write", projectRoot: root, stateDir });
  appendEvent(db, t1, "model.turn", { text: "done" }, { actor: "model", tokensIn: 50, tokensOut: 7, costUsd: 0.25 });
  appendTranscript(db, t1, [
    { source: "model", item: { kind: "assistant", text: "Changed a.txt to v1 as asked.", reasoning: [], toolCalls: [] } },
  ]);
  appendEvent(db, t1, "run.completed", {}, { actor: "kernel" });
  const deps = { catalog: defaultCatalog(), db, sessions, stateDir } as unknown as SessionDeps;
  return { db, root, deps, src, id: String(c.checkpointId) };
}

describe("checkpoint timeline", () => {
  test("rows carry trigger, a stored card and branch; restores show with an undo checkpoint", async () => {
    const s = await setup();
    try {
      const before = rewindList(s.deps, { sessionId: s.src });
      const row = before.checkpoints.find((c) => c.checkpointId === s.id)!;
      expect(row.trigger).toBe("PRE_TURN");
      expect(row.card).toContain("Changed a.txt to v1");
      expect(row.card).toContain("Files: a.txt");
      expect(row.card!.split(/\s+/).length).toBeLessThanOrEqual(60);
      expect(row.branchId).toBe(0);
      const stored = s.db.query("SELECT card FROM checkpoints WHERE id = ?").get(Number(s.id)) as { card: string };
      expect(stored.card).toBe(row.card!);

      const preview = checkpointDiff(s.deps, { sessionId: s.src, checkpointId: s.id });
      expect(preview.files).toEqual([{ path: "a.txt", change: "restore" }]);

      await runRewind(s.deps, s.src, s.id);
      expect(readFileSync(join(s.root, "a.txt"), "utf8")).toBe("v0");
      const after = rewindList(s.deps, { sessionId: s.src });
      expect(RewindListResult.safeParse(after).success).toBe(true);
      expect(after.branches!.length).toBe(2);
      const abandoned = after.branches!.find((b) => !b.active)!;
      expect(abandoned.costUsd).toBeCloseTo(0.25);
      expect(abandoned.prompt).toBe("make a.txt say v1");
      expect(after.restores!.length).toBe(1);
      const undo = after.restores![0]!.undoCheckpointId!;
      expect(typeof undo).toBe("string");
      await runRewind(s.deps, s.src, undo, { mode: "files" });
      expect(readFileSync(join(s.root, "a.txt"), "utf8")).toBe("v1");
    } finally {
      s.db.close();
    }
  });

  test("checkpoints.pin pins only checkpoints of the given session", async () => {
    const s = await setup();
    try {
      expect(checkpointPin(s.deps, { sessionId: s.src, checkpointId: s.id, pinned: true })).toEqual({ sessionId: s.src, checkpointId: s.id, pinned: true });
      expect((s.db.query("SELECT pinned FROM checkpoints WHERE id = ?").get(Number(s.id)) as { pinned: number }).pinned).toBe(1);
      const other = s.deps.sessions.create({ projectRoot: s.root, mode: "build" }).sessionId;
      expect(() => checkpointPin(s.deps, { sessionId: other, checkpointId: s.id, pinned: false })).toThrow(/not in session/);
      expect((s.db.query("SELECT pinned FROM checkpoints WHERE id = ?").get(Number(s.id)) as { pinned: number }).pinned).toBe(1);
    } finally {
      s.db.close();
    }
  });

  test("a card built after a rewind lists only that turn's files, not the restore snapshot", async () => {
    const s = await setup();
    try {
      const t2 = s.deps.sessions.beginTurn(s.src).runId;
      startRun(s.db, t2);
      await write(s.db, t2, s.root, s.deps.stateDir, "b.txt", "new");
      await runRewind(s.deps, s.src, s.id);
      const row = rewindList(s.deps, { sessionId: s.src }).checkpoints.find((c) => c.checkpointId === s.id)!;
      expect(row.card).toContain("Files: a.txt.");
      expect(row.card).not.toContain("b.txt");
    } finally {
      s.db.close();
    }
  });
});
