import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { expireCheckpoints } from "../src/core/store/retention.ts";
import { writeManifest } from "../src/core/state-dir.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";

const dirs: string[] = [];
let savedPath: string | undefined;
const EXE = process.platform === "win32" ? ".exe" : "";

function scratch(name: string) {
  const base = mkdtempSync(join(tmpdir(), `lma-pv-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, "tests"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir };
}

beforeAll(() => {
  const base = mkdtempSync(join(tmpdir(), "lma-pv-bin-"));
  dirs.push(base);
  const bin = join(base, "bin");
  mkdirSync(bin);
  const nodeLink = join(bin, `node${EXE}`);
  try {
    linkSync(process.execPath, nodeLink);
  } catch {
    copyFileSync(process.execPath, nodeLink);
  }
  savedPath = process.env.PATH;
  process.env.PATH = [bin, savedPath ?? ""].join(delimiter);
});

afterAll(() => {
  if (savedPath !== undefined) process.env.PATH = savedPath;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Db = ReturnType<typeof openLog>;

async function write(db: Db, root: string, stateDir: string, rel: string, content: string) {
  const abs = join(root, rel);
  const output = await writeFileTool.run({ path: rel, content }, { projectRoot: root, abs, stateDir });
  appendEvent(
    db,
    "r1",
    "tool.result",
    {
      tool: "write_file",
      ok: true,
      effectClass: "file_write",
      reversibility: "reversible",
      targetHash: hashCanonicalPath(abs),
      targetManifestRef: writeManifest(stateDir, { abs }),
      output,
    },
    { actor: "tool" },
  );
}

function record(db: Db, id: number) {
  const row = db.query("SELECT trigger, verifier FROM checkpoints WHERE id = ?").get(id) as { trigger: string; verifier: string };
  expect(row.trigger).toBe("POST_VERIFIER");
  return JSON.parse(row.verifier) as {
    ok: boolean;
    label: string;
    suiteModified: { deletedFiles: string[]; countDrop: unknown; removedAssertions: { path: string; lines: number }[] } | null;
  };
}

const TEST_A = 'test("a", () => {\n  expect(1).toBe(1);\n  expect(2).toBe(2);\n});\n';

describe("POST_VERIFIER checkpoints", () => {
  test("labels: PASS, deleted file, removed assertion, count drop, and a failed record survives retention", async () => {
    const { root, stateDir } = scratch("labels");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      writeFileSync(join(root, "tests", "keep.test.ts"), "expect(0)");
      writeFileSync(join(root, "tests", "gone.test.ts"), "expect(9)");
      createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });
      await write(db, root, stateDir, "tests/a.test.ts", TEST_A);
      const counts = (total: number) => ({ passed: total, failed: 0, total });
      const v = (ok: boolean, total: number) => ({ ok, kind: "test_command", command: "bun test", counts: counts(total) });

      const pass = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "POST_VERIFIER", projectRoot: root, stateDir, verifier: v(true, 3) });
      expect(record(db, pass.checkpointId).label).toBe("PASS");
      const ev = readRun(db, "r1").filter((e) => e.kind === "checkpoint.created").at(-1)!;
      expect((JSON.parse(ev.payload) as { verifier: { label: string } }).verifier.label).toBe("PASS");

      await write(db, root, stateDir, "tests/a.test.ts", 'test("a", () => {\n  expect(1).toBe(1);\n});\n');
      const weak = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "POST_VERIFIER", projectRoot: root, stateDir, verifier: v(true, 3) });
      const weakRec = record(db, weak.checkpointId);
      expect(weakRec.label).toBe("PASS");

      unlinkSync(join(root, "tests", "gone.test.ts"));
      const del = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "POST_VERIFIER", projectRoot: root, stateDir, verifier: v(true, 3) });
      const delRec = record(db, del.checkpointId);
      expect(delRec.label).toBe("PASS (TEST_SUITE_MODIFIED)");
      expect(delRec.suiteModified!.deletedFiles).toEqual(["tests/gone.test.ts"]);

      const drop = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "POST_VERIFIER", projectRoot: root, stateDir, verifier: v(true, 2) });
      expect(record(db, drop.checkpointId).suiteModified!.countDrop).toEqual({ from: 3, to: 2 });

      const fail = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "POST_VERIFIER", projectRoot: root, stateDir, verifier: v(false, 2) });
      expect(record(db, fail.checkpointId)).toMatchObject({ ok: false, label: "FAIL" });
      db.exec("UPDATE checkpoints SET created_at = '2000-01-01T00:00:00.000Z'");
      createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "later", projectRoot: root, stateDir });
      expireCheckpoints(db, Date.now());
      const expired = (id: number) =>
        (db.query("SELECT expired_at FROM checkpoints WHERE id = ?").get(id) as { expired_at: string | null }).expired_at;
      expect(expired(fail.checkpointId)).toBeNull();
      expect(expired(pass.checkpointId)).not.toBeNull();
    } finally {
      db.close();
    }
  });

  test("removing an assertion from a test file the run wrote marks the suite modified", async () => {
    const { root, stateDir } = scratch("assert");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      writeFileSync(join(root, "tests", "a.test.ts"), TEST_A);
      writeFileSync(join(root, "tests", "other.test.ts"), TEST_A);
      createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });
      await write(db, root, stateDir, "tests/a.test.ts", 'test("a", () => {\n  expect(1).toBe(1);\n});\n');
      writeFileSync(join(root, "tests", "other.test.ts"), 'test("a", () => {});\n');
      const c = createCheckpoint(db, "r1", { registry: defaultRegistry(),
        label: "POST_VERIFIER",
        projectRoot: root,
        stateDir,
        verifier: { ok: true, kind: "file_hash", nodeId: "v1" },
      });
      const rec = record(db, c.checkpointId);
      expect(rec.label).toBe("PASS (TEST_SUITE_MODIFIED)");
      expect(rec.suiteModified!.removedAssertions).toEqual([{ path: "tests/a.test.ts", lines: 1 }]);
    } finally {
      db.close();
    }
  });

  test("a foreground test command becomes the POST_VERIFIER checkpoint; other commands stay POST_EXEC", async () => {
    const { root, stateDir } = scratch("dispatch");
    writeFileSync(join(root, "tests", "ok.test.ts"), 'import { test } from "bun:test";\ntest("ok", () => {});\n');
    writeFileSync(join(root, "ok.mjs"), 'require("node:fs").writeFileSync("out.txt", "x");\n');
    const registry = createRegistry([runCmdTool]);
    const m: GraphManifestSpec = {
      id: "pv",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "act-1",
      planEnvelope: { allowedTools: ["run_cmd"], maxEffectClass: "persistent_effect", allowOutsideRoot: false },
      nodes: [
        { id: "act-1", kind: "act", tool: "run_cmd", args: { command: "bun test ./tests/ok.test.ts" } },
        { id: "act-2", kind: "act", tool: "run_cmd", args: { command: "node ok.mjs" } },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "act-1", to: "act-2" },
        { from: "act-2", to: "stop-1" },
      ],
    };
    const db = openLog(":memory:");
    try {
      const opts = { mode: "build" as const, projectRoot: root, stateDir, registry };
      let out = await runGraph(db, "pv", m, { ...opts, approvePlan: true as const });
      for (let i = 0; out.status === "paused" && i < 5; i++) {
        out = await resumeGraph(db, "pv", { ...opts, humanApprovalId: `h-${i}` });
      }
      expect(out.status).toBe("succeeded");
      const rows = db.query("SELECT label, verifier FROM checkpoints WHERE run_id = 'pv' AND label IN ('POST_EXEC', 'POST_VERIFIER') ORDER BY id").all() as {
        label: string;
        verifier: string | null;
      }[];
      expect(rows.map((r) => r.label)).toEqual(["POST_VERIFIER", "POST_EXEC"]);
      const rec = JSON.parse(rows[0]!.verifier!) as { ok: boolean; kind: string; command: string; counts: { passed: number } | null };
      expect(rec).toMatchObject({ ok: true, kind: "test_command", command: "bun test ./tests/ok.test.ts" });
      expect(rec.counts?.passed).toBe(1);
      expect(rows[1]!.verifier).toBeNull();
    } finally {
      db.close();
    }
  });
});
