import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, setRunStatus, startRun } from "../src/core/event-log.ts";
import { sha256Hex, writeManifest } from "../src/core/state-dir.ts";
import { appendHookChanged, HOOK_CHANGED_MAX_FILES } from "../src/core/store/hook-changes.ts";
import { executeVerifyNode } from "../src/graph/verifier.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

let base: string;
let count = 0;
const dbs: Array<ReturnType<typeof openLog>> = [];

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "verifier-hook-changes-")));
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

function logWrite(db: ReturnType<typeof openLog>, stateDir: string, abs: string, postSha256: string, nodeId = "n1") {
  appendEvent(
    db,
    "r1",
    "tool.result",
    {
      nodeId,
      tool: "write_file",
      effectClass: "file_write",
      targetHash: hashCanonicalPath(abs),
      targetManifestRef: writeManifest(stateDir, { abs }),
      ok: true,
      output: { abs, postSha256 },
    },
    { actor: "tool" },
  );
}

describe("effects_hash with hook.changed", () => {
  test("passes after edit and janitor change, and fails on later external change", async () => {
    const { db, projectRoot, stateDir } = setup();
    const abs = join(projectRoot, "a.ts");
    const edited = "const x=1\n";
    const formatted = "const x = 1;\n";
    writeFileSync(abs, formatted);

    logWrite(db, stateDir, abs, sha256Hex(edited));
    appendHookChanged(db, "r1", {
      hook: "prettier",
      hash: "h".repeat(64),
      when: "edit",
      projectRoot,
      stateDir,
      files: [{ path: "a.ts", postSha256: sha256Hex(formatted) }],
    });

    const ok = await executeVerifyNode({
      db,
      runId: "r1",
      nodeId: "v1",
      spec: { verifierKind: "effects_hash" },
      projectRoot,
      registry: defaultRegistry(),
      stateDir,
    });
    expect(ok).toMatchObject({ passed: true });

    writeFileSync(abs, "const x = 999;\n");
    const drift = await executeVerifyNode({
      db,
      runId: "r1",
      nodeId: "v2",
      spec: { verifierKind: "effects_hash" },
      projectRoot,
      registry: defaultRegistry(),
      stateDir,
    });
    expect(drift.passed).toBe(false);
    expect(drift.reason).toContain(`expected ${sha256Hex(formatted)}`);
  });

  test("fails when hook.changed came before the last edit", async () => {
    const { db, projectRoot, stateDir } = setup();
    const abs = join(projectRoot, "b.ts");
    const v1 = "a\n";
    const fmt = "a;\n";
    const v2 = "b\n";
    writeFileSync(abs, fmt);

    logWrite(db, stateDir, abs, sha256Hex(v1), "n1");
    appendHookChanged(db, "r1", {
      hook: "prettier",
      hash: "h".repeat(64),
      when: "edit",
      projectRoot,
      stateDir,
      files: [{ path: "b.ts", postSha256: sha256Hex(fmt) }],
    });
    logWrite(db, stateDir, abs, sha256Hex(v2), "n2");

    const res = await executeVerifyNode({
      db,
      runId: "r1",
      nodeId: "v1",
      spec: { verifierKind: "effects_hash" },
      projectRoot,
      registry: defaultRegistry(),
      stateDir,
    });
    expect(res.passed).toBe(false);
    expect(res.reason).toContain(`expected ${sha256Hex(v2)}`);
  });

  test("handles deletion by janitor and fails if truncated", async () => {
    const { db, projectRoot, stateDir } = setup();
    const abs = join(projectRoot, "c.ts");
    writeFileSync(abs, "temp");
    logWrite(db, stateDir, abs, sha256Hex("temp"));
    unlinkSync(abs);
    appendHookChanged(db, "r1", {
      hook: "clean",
      hash: "h".repeat(64),
      when: "edit",
      projectRoot,
      stateDir,
      files: [{ path: "c.ts", postSha256: null }],
    });
    const deletedOk = await executeVerifyNode({
      db,
      runId: "r1",
      nodeId: "v1",
      spec: { verifierKind: "effects_hash" },
      projectRoot,
      registry: defaultRegistry(),
      stateDir,
    });
    expect(deletedOk.passed).toBe(true);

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
    const truncFail = await executeVerifyNode({
      db,
      runId: "r1",
      nodeId: "v2",
      spec: { verifierKind: "effects_hash" },
      projectRoot,
      registry: defaultRegistry(),
      stateDir,
    });
    expect(truncFail.passed).toBe(false);
    expect(truncFail.reason).toContain("exceeded 2000 files");
  });
});
