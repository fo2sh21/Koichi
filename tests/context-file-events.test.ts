import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { contextFileTool } from "../src/tools/context-file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch() {
  const base = mkdtempSync(join(tmpdir(), "lma-ctxevt-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, rootReal: realpathSync(root), stateDir };
}

type Db = ReturnType<typeof openLog>;

function proposed(db: Db, runId: string, tool: string, args: Record<string, unknown>): number {
  return appendEvent(db, runId, "tool.proposed", { tool, args }, { actor: "model" }).id;
}

function resulted(db: Db, runId: string, tool: string, proposalId: number, output: Record<string, unknown>): number {
  return appendEvent(db, runId, "tool.result", { tool, proposalId, ok: true, output }, { actor: "kernel" }).seq;
}

function ctxFor(root: string, stateDir: string | undefined, db: Db, runId = "r") {
  return { projectRoot: root, runId, log: db, stateDir };
}

type Out = {
  found: boolean;
  content?: string;
  changedSince?: string;
  checkpoint?: string;
  existed?: boolean;
  source?: string;
  exact?: boolean;
  note?: string;
  error?: string;
};

describe("context_file event replay", () => {
  test("a write_file after the checkpoint is returned exactly with source events", () => {
    const { root, rootReal, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      writeFileSync(join(root, "a.txt"), "v1\n");
      const ck = createCheckpoint(db, "r", { label: "base", projectRoot: root, stateDir });
      const v2 = "v2\n";
      const pid = proposed(db, "r", "write_file", { path: "a.txt", content: v2 });
      const wseq = resulted(db, "r", "write_file", pid, {
        path: "a.txt",
        abs: join(rootReal, "a.txt"),
        existedBefore: true,
        preSha256: sha256Hex("v1\n"),
        postSha256: sha256Hex(v2),
      });
      writeFileSync(join(root, "a.txt"), v2);
      const out = contextFileTool.run({ path: "a.txt", at: wseq }, ctxFor(root, stateDir, db)) as Out;
      expect(out).toMatchObject({ found: true, content: v2, source: "events", exact: true, changedSince: "unchanged" });
      expect(out.checkpoint).toBe(`#${ck.seq} base`);
    } finally {
      db.close();
    }
  });

  test("an exact edit_file chain applies on checkpoint content", () => {
    const { root, rootReal, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      writeFileSync(join(root, "b.txt"), "hello world\n");
      const ck = createCheckpoint(db, "r", { label: "base", projectRoot: root, stateDir });
      const after1 = "hello there\n";
      const p1 = proposed(db, "r", "edit_file", { path: "b.txt", old_string: "world", new_string: "there" });
      resulted(db, "r", "edit_file", p1, {
        path: "b.txt",
        abs: join(rootReal, "b.txt"),
        postSha256: sha256Hex(after1),
        replacements: 1,
      });
      const after2 = "goodbye there\n";
      const p2 = proposed(db, "r", "edit_file", { path: "b.txt", old_string: "hello", new_string: "goodbye" });
      const eseq = resulted(db, "r", "edit_file", p2, {
        path: "b.txt",
        abs: join(rootReal, "b.txt"),
        postSha256: sha256Hex(after2),
        replacements: 1,
      });
      void ck;
      writeFileSync(join(root, "b.txt"), after2);
      const out = contextFileTool.run({ path: "b.txt", at: eseq }, ctxFor(root, stateDir, db)) as Out;
      expect(out).toMatchObject({ found: true, content: after2, source: "events", exact: true });
    } finally {
      db.close();
    }
  });

  test("an edit whose postSha256 does not match gives exact:false with that seq", () => {
    const { root, rootReal, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      writeFileSync(join(root, "c.txt"), "alpha beta\n");
      createCheckpoint(db, "r", { label: "base", projectRoot: root, stateDir });
      const pid = proposed(db, "r", "edit_file", { path: "c.txt", old_string: "beta", new_string: "GAMMA" });
      const eseq = resulted(db, "r", "edit_file", pid, {
        path: "c.txt",
        abs: join(rootReal, "c.txt"),
        postSha256: sha256Hex("something else entirely\n"),
        replacements: 1,
      });
      const out = contextFileTool.run({ path: "c.txt", at: eseq }, ctxFor(root, stateDir, db)) as Out;
      expect(out).toMatchObject({ found: true, content: "alpha beta\n", exact: false });
      expect(out.note).toContain(`#${eseq}`);
    } finally {
      db.close();
    }
  });

  test("a deferred 64k write gives exact:false", () => {
    const { root, rootReal, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      writeFileSync(join(root, "big.txt"), "small\n");
      createCheckpoint(db, "r", { label: "base", projectRoot: root, stateDir });
      const pid = proposed(db, "r", "write_file", { path: "big.txt", content: "[deferred-over-64k]" });
      const wseq = resulted(db, "r", "write_file", pid, {
        path: "big.txt",
        abs: join(rootReal, "big.txt"),
        postSha256: sha256Hex("x".repeat(70000)),
      });
      const out = contextFileTool.run({ path: "big.txt", at: wseq }, ctxFor(root, stateDir, db)) as Out;
      expect(out).toMatchObject({ found: true, content: "small\n", exact: false });
      expect(out.note).toContain(`#${wseq}`);
    } finally {
      db.close();
    }
  });

  test("no checkpoint but a full read gives source events", () => {
    const { root, rootReal, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      writeFileSync(join(root, "seen.txt"), "seen\n");
      const pid = proposed(db, "r", "read_file", { path: "seen.txt" });
      const rseq = resulted(db, "r", "read_file", pid, {
        path: "seen.txt",
        abs: join(rootReal, "seen.txt"),
        truncated: false,
        content: "seen\n",
      });
      const out = contextFileTool.run({ path: "seen.txt", at: rseq }, ctxFor(root, stateDir, db)) as Out;
      expect(out).toMatchObject({ found: true, content: "seen\n", existed: true, source: "events", exact: true });
      expect("checkpoint" in out).toBe(false);
    } finally {
      db.close();
    }
  });

  test("a run_cmd after the source gives exact:false naming the run_cmd seq", () => {
    const { root, rootReal, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      writeFileSync(join(root, "d.txt"), "v1\n");
      createCheckpoint(db, "r", { label: "base", projectRoot: root, stateDir });
      const v2 = "v2\n";
      const pid = proposed(db, "r", "write_file", { path: "d.txt", content: v2 });
      resulted(db, "r", "write_file", pid, {
        path: "d.txt",
        abs: join(rootReal, "d.txt"),
        postSha256: sha256Hex(v2),
      });
      const cp = proposed(db, "r", "run_cmd", { command: "bun test" });
      const cseq = resulted(db, "r", "run_cmd", cp, { exitCode: 0, output: "3 pass\n" });
      writeFileSync(join(root, "d.txt"), v2);
      const out = contextFileTool.run({ path: "d.txt", at: cseq }, ctxFor(root, stateDir, db)) as Out;
      expect(out).toMatchObject({ found: true, content: v2, exact: false });
      expect(out.note).toContain(`#${cseq}`);
    } finally {
      db.close();
    }
  });

  test("delete_path gives existed:false", () => {
    const { root, rootReal, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      writeFileSync(join(root, "gone.txt"), "bye\n");
      createCheckpoint(db, "r", { label: "base", projectRoot: root, stateDir });
      const pid = proposed(db, "r", "delete_path", { path: "gone.txt" });
      const dseq = resulted(db, "r", "delete_path", pid, { path: "gone.txt", abs: join(rootReal, "gone.txt"), kind: "file" });
      unlinkSync(join(root, "gone.txt"));
      const out = contextFileTool.run({ path: "gone.txt", at: dseq }, ctxFor(root, stateDir, db)) as Out;
      expect(out).toMatchObject({ found: true, existed: false, content: "", source: "events", exact: true });
    } finally {
      db.close();
    }
  });

  test("at before the write still shows the checkpoint exactly", () => {
    const { root, rootReal, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      writeFileSync(join(root, "e.txt"), "v1\n");
      const ck = createCheckpoint(db, "r", { label: "base", projectRoot: root, stateDir });
      const pid = proposed(db, "r", "write_file", { path: "e.txt", content: "v2\n" });
      resulted(db, "r", "write_file", pid, {
        path: "e.txt",
        abs: join(rootReal, "e.txt"),
        postSha256: sha256Hex("v2\n"),
      });
      const out = contextFileTool.run({ path: "e.txt", at: ck.seq }, ctxFor(root, stateDir, db)) as Out;
      expect(out).toMatchObject({ found: true, content: "v1\n", source: "checkpoint", exact: true });
      expect(out.note).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("a rollback after the source gives exact:false naming the rollback seq", () => {
    const { root, rootReal, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      writeFileSync(join(root, "r.txt"), "v1\n");
      const ck = createCheckpoint(db, "r", { label: "base", projectRoot: root, stateDir });
      const pid = proposed(db, "r", "write_file", { path: "r.txt", content: "v2\n" });
      resulted(db, "r", "write_file", pid, { path: "r.txt", abs: join(rootReal, "r.txt"), postSha256: sha256Hex("v2\n") });
      const rseq = appendEvent(db, "r", "rollback.completed", { checkpointId: ck.checkpointId }, { actor: "kernel" }).seq;
      const out = contextFileTool.run({ path: "r.txt", at: rseq }, ctxFor(root, stateDir, db)) as Out;
      expect(out).toMatchObject({ found: true, content: "v1\n", source: "checkpoint", exact: false });
      expect(out.note).toContain(`rollback at #${rseq}`);
    } finally {
      db.close();
    }
  });

  test("content rebuilt from events is cleaned like checkpoint content", () => {
    const { root, rootReal, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      const v = "red \u001b[31mtext\u001b[0m\n";
      const pid = proposed(db, "r", "write_file", { path: "e.txt", content: v });
      const wseq = resulted(db, "r", "write_file", pid, { path: "e.txt", abs: join(rootReal, "e.txt"), postSha256: sha256Hex(v) });
      writeFileSync(join(root, "e.txt"), v);
      const out = contextFileTool.run({ path: "e.txt", at: wseq }, ctxFor(root, stateDir, db)) as Out;
      expect(out).toMatchObject({ found: true, source: "events", exact: true, changedSince: "unchanged", content: "red text\n" });
    } finally {
      db.close();
    }
  });
});
