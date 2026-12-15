import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { sessionBranches } from "../src/core/session-branches.ts";
import { runRewind, type RewindReport } from "../src/daemon/sessions/rewind-command.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { sha256Hex, writeManifest } from "../src/core/state-dir.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Db = ReturnType<typeof openLog>;

function scratch(name: string) {
  const base = mkdtempSync(join(tmpdir(), `lma-rwm-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  return { root, stateDir };
}

function startTurn(db: Db, n: number, prompt?: string): string {
  const runId = `t${n}`;
  startRun(db, runId);
  appendEvent(db, "ses", "session.turn_started", { runId, turn: n }, { actor: "kernel" });
  db.exec(`INSERT OR IGNORE INTO proj_session_runs(run_id, turn_run_id, turn) VALUES ('ses', '${runId}', ${n})`);
  if (prompt !== undefined) appendTranscript(db, runId, [{ source: "user", item: { kind: "user_text", text: prompt } }]);
  return runId;
}

async function write(db: Db, runId: string, root: string, stateDir: string, rel: string, content: string) {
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

async function twoTurns(name: string) {
  const { root, stateDir } = scratch(name);
  const db = openLog(":memory:");
  startRun(db, "ses");
  writeFileSync(join(root, "a.txt"), "v0");
  writeFileSync(join(root, "b.txt"), "v0");
  startTurn(db, 1, "first");
  const t2 = startTurn(db, 2);
  const c = createCheckpoint(db, t2, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });
  appendTranscript(db, t2, [{ source: "user", item: { kind: "user_text", text: "second try" } }]);
  await write(db, t2, root, stateDir, "a.txt", "v1");
  await write(db, t2, root, stateDir, "b.txt", "v1");
  const deps = {
    db,
    sessions: { get: () => ({ turn: null, projectRoot: root, sessionId: "ses" }), runIds: () => ["ses", "t1", "t2"] },
    stateDir,
    catalog: defaultCatalog(),
  } as unknown as SessionDeps;
  return { db, root, deps, id: String(c.checkpointId) };
}

const read = (root: string, rel: string) => readFileSync(join(root, rel), "utf8");

describe("rewind modes", () => {
  test("conversation only cuts the conversation, keeps files and returns the abandoned prompt", async () => {
    const s = await twoTurns("conv");
    try {
      const report: RewindReport = {};
      const out = await runRewind(s.deps, "ses", s.id, { mode: "conversation", report });
      expect(out).toContain("files unchanged");
      expect(read(s.root, "a.txt")).toBe("v1");
      const ev = readRun(s.db, "ses").filter((e) => e.kind === "session.rewound");
      expect(ev.length).toBe(1);
      expect(JSON.parse(ev[0]!.payload)).toMatchObject({ mode: "conversation", restoredPaths: [] });
      expect(report.prompt).toBe("second try");
      expect(sessionBranches(s.db, "ses").length).toBe(2);
    } finally {
      s.db.close();
    }
  });

  test("files only restores files without cutting the conversation", async () => {
    const s = await twoTurns("files");
    try {
      const report: RewindReport = {};
      const out = await runRewind(s.deps, "ses", s.id, { mode: "files", report });
      expect(out).toContain("conversation unchanged");
      expect(read(s.root, "a.txt")).toBe("v0");
      const ses = readRun(s.db, "ses");
      expect(ses.some((e) => e.kind === "session.rewound")).toBe(false);
      const restored = ses.filter((e) => e.kind === "session.files_restored");
      expect(restored.length).toBe(1);
      expect(typeof (JSON.parse(restored[0]!.payload) as { journalId?: unknown }).journalId).toBe("string");
      expect(report.prompt).toBeUndefined();
      expect(sessionBranches(s.db, "ses").length).toBe(1);
    } finally {
      s.db.close();
    }
  });

  test("keepExternal restores everything except the files the user changed", async () => {
    const s = await twoTurns("keep");
    try {
      writeFileSync(join(s.root, "b.txt"), "user bytes");
      await expect(runRewind(s.deps, "ses", s.id)).rejects.toThrow(/changed outside the agent/);
      const out = await runRewind(s.deps, "ses", s.id, { keepExternal: true });
      expect(read(s.root, "a.txt")).toBe("v0");
      expect(read(s.root, "b.txt")).toBe("user bytes");
      expect(out).toContain("Not restored: b.txt");
    } finally {
      s.db.close();
    }
  });
});
