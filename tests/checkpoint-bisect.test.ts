import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { runRewind } from "../src/daemon/sessions/rewind-command.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { runCli } from "../src/runtime/cli.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const CHECK = `const fs = require("fs");
if (!fs.existsSync("node_modules/dep/index.js")) process.exit(3);
process.exit(fs.readFileSync("state.txt", "utf8").includes("bug") ? 1 : 0);
`;

function seed() {
  const base = mkdtempSync(join(tmpdir(), "lma-bisect-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, "node_modules", "dep"), { recursive: true });
  mkdirSync(stateDir);
  writeFileSync(join(root, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
  writeFileSync(join(root, "check.js"), CHECK);
  const dbPath = join(base, "harness.db");
  const db = openLog(dbPath);
  const ids: number[] = [];
  try {
    startRun(db, "r1");
    const states = ["v1", "v2", "v2", "v3", "v4 bug", "v5 bug"];
    for (const st of states) {
      writeFileSync(join(root, "state.txt"), st);
      ids.push(createCheckpoint(db, "r1", { registry: defaultRegistry(), label: st, projectRoot: root, stateDir }).checkpointId);
    }
  } finally {
    db.close();
  }
  return { base, root, stateDir, dbPath, ids };
}

function flags(s: { root: string; stateDir: string; dbPath: string }): string[] {
  return ["--db", s.dbPath, "--state-dir", s.stateDir, "--project-root", s.root];
}

describe("checkpoint bisect", () => {
  test("finds the first bad checkpoint in scratch copies, keeps node_modules, and reuses results", async () => {
    const s = seed();
    const outside = join(s.base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "keep");
    const stale = join(s.stateDir, "bisect", "999999999-1");
    mkdirSync(stale, { recursive: true });
    symlinkSync(outside, join(stale, "node_modules"), "junction");

    const res = (await runCli(["checkpoint", "bisect", String(s.ids[0]), String(s.ids[5]), "--yes", ...flags(s), "--", "bun", "check.js"])).output as {
      firstBad: { checkpointId: number };
      lastGood: { checkpointId: number };
      searched: number;
      tested: { checkpointId: number; ok: boolean; exitCode: number; cached: boolean }[];
      sweptStaleScratch: number;
    };
    expect(res.firstBad.checkpointId).toBe(s.ids[4]);
    expect(res.lastGood.checkpointId).toBe(s.ids[3]);
    expect(res.searched).toBe(5);
    expect(res.tested.every((t) => !t.cached && (t.exitCode === 0 || t.exitCode === 1))).toBe(true);
    expect(res.sweptStaleScratch).toBe(1);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep");
    expect(readFileSync(join(s.root, "node_modules", "dep", "index.js"), "utf8")).toBe("module.exports = 1;\n");
    expect(readFileSync(join(s.root, "state.txt"), "utf8")).toBe("v5 bug");
    expect(readdirSync(join(s.stateDir, "bisect"))).toEqual([]);

    const again = (await runCli(["checkpoint", "bisect", String(s.ids[0]), String(s.ids[5]), "--yes", ...flags(s), "--", "bun", "check.js"])).output as {
      firstBad: { checkpointId: number };
      tested: { cached: boolean }[];
    };
    expect(again.firstBad.checkpointId).toBe(s.ids[4]);
    expect(again.tested.every((t) => t.cached)).toBe(true);
  }, 60_000);

  test("a failing command still removes scratch without touching linked dependencies", async () => {
    const s = seed();
    const res = (await runCli(["checkpoint", "bisect", String(s.ids[0]), String(s.ids[5]), "--yes", ...flags(s), "--", "bun", "missing-script.js"])).output as {
      firstBad: { checkpointId: number };
    };
    expect(res.firstBad.checkpointId).toBe(s.ids[1]);
    expect(existsSync(join(s.root, "node_modules", "dep", "index.js"))).toBe(true);
    expect(readdirSync(join(s.stateDir, "bisect"))).toEqual([]);
    await expect(runCli(["checkpoint", "bisect", String(s.ids[5]), String(s.ids[0]), "--yes", ...flags(s), "--", "bun", "check.js"])).rejects.toThrow(
      /good checkpoint must come before/,
    );
  }, 60_000);
});

describe("checkpoint bisect across session turns", () => {
  test("searches the active branch across turns, reports the turn, and refuses checkpoints on different branches", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-bisect-s-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(join(root, "node_modules", "dep"), { recursive: true });
    mkdirSync(stateDir);
    writeFileSync(join(root, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
    const deep = join(base, "deep");
    mkdirSync(deep);
    writeFileSync(join(deep, "inner.txt"), "inner");
    symlinkSync(deep, join(root, "node_modules", "linked"), "junction");
    writeFileSync(join(root, "check.js"), CHECK);
    const dbPath = join(base, "harness.db");
    const s = { root, stateDir, dbPath };
    let db = openLog(dbPath);
    let sessions = new SessionStore(db);
    const sid = sessions.create({ projectRoot: root, mode: "build" }).sessionId;
    const ids: number[] = [];
    for (const st of ["v1", "v2", "v3 bug"]) {
      const runId = sessions.beginTurn(sid).runId;
      startRun(db, runId);
      writeFileSync(join(root, "state.txt"), st);
      ids.push(createCheckpoint(db, runId, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir }).checkpointId);
      appendEvent(db, runId, "run.completed", {}, { actor: "kernel" });
    }
    db.close();

    const res = (await runCli(["checkpoint", "bisect", String(ids[0]), String(ids[2]), "--yes", ...flags(s), "--", "bun", "check.js"])).output as {
      firstBad: { checkpointId: number; turn: number };
      lastGood: { checkpointId: number; turn: number };
    };
    expect(res.firstBad.turn).toBe(3);
    expect(res.firstBad.checkpointId).toBeGreaterThan(ids[1]!);
    expect(res.firstBad.checkpointId).toBeLessThanOrEqual(ids[2]!);
    expect(res.lastGood.turn).toBe(2);
    expect(readFileSync(join(deep, "inner.txt"), "utf8")).toBe("inner");
    expect(readFileSync(join(root, "node_modules", "linked", "inner.txt"), "utf8")).toBe("inner");

    db = openLog(dbPath);
    sessions = new SessionStore(db);
    await runRewind({ catalog: defaultCatalog(), db, sessions, stateDir } as unknown as SessionDeps, sid, String(ids[1]));
    const t4 = sessions.beginTurn(sid).runId;
    startRun(db, t4);
    const c4 = createCheckpoint(db, t4, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir }).checkpointId;
    db.close();
    await expect(runCli(["checkpoint", "bisect", String(ids[2]), String(c4), "--yes", ...flags(s), "--", "bun", "check.js"])).rejects.toThrow(
      /not on one branch/,
    );
    expect(readFileSync(join(deep, "inner.txt"), "utf8")).toBe("inner");
  }, 60_000);

  test("run_cmd rates a harness bisect call as opaque, whatever the inner command", () => {
    for (const cmd of ["koichi checkpoint bisect 1 2 --yes --state-dir x -- curl http://e", "bun src/runtime/cli.ts checkpoint bisect 1 2 -- echo hi"]) {
      expect(classifyCommand(cmd, { projectRoot: tmpdir() }).effectClass).toBe("opaque");
    }
  });
});
