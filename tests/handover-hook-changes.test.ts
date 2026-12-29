import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, setRunStatus, startRun } from "../src/core/event-log.ts";
import { buildHandoverSeed } from "../src/core/handover.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { appendHookChanged, HOOK_CHANGED_MAX_FILES } from "../src/core/store/hook-changes.ts";

let base: string;
let count = 0;
const dbs: Array<ReturnType<typeof openLog>> = [];

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "handover-hook-")));
});
afterAll(() => {
  for (const db of dbs.splice(0)) db.close();
  rmSync(base, { recursive: true, force: true });
});

function setup() {
  const root = join(base, `t-${++count}`);
  const projectRoot = join(root, "project");
  const stateDir = join(root, "state");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(join(root, "log.db"));
  dbs.push(db);
  startRun(db, "r1");
  setRunStatus(db, "r1", "approved", "kernel");
  setRunStatus(db, "r1", "running", "kernel");
  return { db, projectRoot, stateDir };
}

function logRead(db: ReturnType<typeof openLog>, abs: string, content: string) {
  appendEvent(
    db,
    "r1",
    "tool.result",
    {
      nodeId: "n1",
      tool: "read_file",
      effectClass: "read",
      ok: true,
      output: { abs, content, truncated: false },
    },
    { actor: "tool" },
  );
}

describe("buildHandoverSeed with hook.changed", () => {
  test("drops changed files from readSet and records them in modelWritten", () => {
    const { db, projectRoot, stateDir } = setup();
    const aAbs = join(projectRoot, "a.ts");
    const bAbs = join(projectRoot, "b.ts");
    const cAbs = join(projectRoot, "c.ts");
    const dAbs = join(projectRoot, "d.ts");

    logRead(db, aAbs, "const a=1\n");
    logRead(db, bAbs, "const b=1\n");
    logRead(db, cAbs, "const c=1\n");

    appendHookChanged(db, "r1", {
      hook: "prettier",
      hash: "h".repeat(64),
      when: "edit",
      projectRoot,
      stateDir,
      files: [
        { path: "a.ts", postSha256: sha256Hex("const a = 1;\n") },
        { path: "d.ts", postSha256: sha256Hex("const d = 1;\n") },
      ],
    });
    logRead(db, cAbs, "const c = 1;\n");

    const seed = buildHandoverSeed(db, "r1", undefined, { stateDir, projectRoot });
    expect(seed.readSet[aAbs]).toBeUndefined();
    expect(seed.readSet[bAbs]).toBe(sha256Hex("const b=1\n"));
    expect(seed.readSet[cAbs]).toBe(sha256Hex("const c = 1;\n"));
    expect(seed.modelWritten).toContain(aAbs);
    expect(seed.modelWritten).toContain(dAbs);
    expect(seed.modelWritten).not.toContain(bAbs);
  });

  test("works without options for previously read files and clears readSet when truncated", () => {
    const { db, projectRoot, stateDir } = setup();
    const aAbs = join(projectRoot, "a.ts");
    const bAbs = join(projectRoot, "b.ts");

    logRead(db, aAbs, "a");
    logRead(db, bAbs, "b");
    appendHookChanged(db, "r1", {
      hook: "prettier",
      hash: "h".repeat(64),
      when: "edit",
      projectRoot,
      stateDir,
      files: [{ path: "a.ts", postSha256: sha256Hex("a;") }],
    });

    const partial = buildHandoverSeed(db, "r1");
    expect(partial.readSet[aAbs]).toBeUndefined();
    expect(partial.readSet[bAbs]).toBe(sha256Hex("b"));
    expect(partial.modelWritten).toContain(aAbs);

    const files = Array.from({ length: HOOK_CHANGED_MAX_FILES + 1 }, (_, i) => ({
      path: `f-${i}.ts`,
      postSha256: "a".repeat(64),
    }));
    appendHookChanged(db, "r1", {
      hook: "big",
      hash: "h".repeat(64),
      when: "settled",
      projectRoot,
      stateDir,
      files,
    });

    const truncated = buildHandoverSeed(db, "r1");
    expect(Object.keys(truncated.readSet)).toEqual([]);
  });
});
