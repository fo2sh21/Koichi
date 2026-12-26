import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint, rollbackToCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { sha256Hex, writeManifest } from "../src/core/state-dir.ts";
import { collectLoggedWrites } from "../src/core/store/logged-writes.ts";
import { restoreSessionToCheckpoint } from "../src/core/store/user-restore.ts";
import { z } from "zod";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { hashCanonicalPath, type ToolDef } from "../src/tools/contracts.ts";
import { defaultRegistry, getTool } from "../src/tools/registry.ts";
import { findKnownBuiltin, restoreTool } from "../src/tools/restore-tool.ts";
import { effectiveRegistry } from "../src/tools/toolsets.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const tempDirs: string[] = [];
afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function scratch(prefix: string) {
  const base = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

type Db = ReturnType<typeof openLog>;

function initSession(db: Db) {
  startRun(db, "ses");
  startRun(db, "t1");
  db.exec("INSERT INTO proj_session_runs(run_id, turn_run_id, turn) VALUES ('ses', 't1', 1)");
}

async function logWrite(db: Db, root: string, stateDir: string, rel: string, content: string) {
  const abs = join(root, rel);
  const out = await writeFileTool.run({ path: rel, content }, { projectRoot: root, abs, stateDir });
  appendEvent(
    db,
    "t1",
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

function logKnownOptionalCalls(db: Db) {
  appendEvent(db, "t1", "tool.result", { tool: "skill", ok: true, effectClass: "read", reversibility: "reversible", output: "opened" }, { actor: "tool" });
  appendEvent(db, "t1", "tool.result", { tool: "guide", ok: true, effectClass: "process_spawn", reversibility: "reversible", output: "guide text" }, { actor: "tool" });
  appendEvent(db, "t1", "tool.result", { tool: "history_find", ok: true, effectClass: "read", reversibility: "reversible", output: "hits" }, { actor: "tool" });
  appendEvent(db, "t1", "tool.result", { tool: "find_symbol", ok: true, effectClass: "read", reversibility: "reversible", output: "symbols" }, { actor: "tool" });
  appendEvent(db, "t1", "tool.result", { tool: "context_list", ok: true, effectClass: "read", reversibility: "reversible", output: "items" }, { actor: "tool" });
  appendEvent(db, "t1", "tool.result", { tool: "run_script", ok: true, effectClass: "read", reversibility: "reversible", output: "script" }, { actor: "tool" });
  appendEvent(db, "t1", "tool.result", { tool: "note_decision", ok: true, effectClass: "read", reversibility: "reversible", output: "noted" }, { actor: "tool" });
}

describe("restore and rollback with base registry across built-in optional tools", () => {
  test("base registry restores cleanly with no flags or block for skill, guide, history, code-graph, context, run_script, note_decision", async () => {
    const { root, stateDir } = scratch("lma-rl-ok-");
    const db = openLog(":memory:");
    try {
      const base = defaultCatalog().base;
      initSession(db);
      writeFileSync(join(root, "a.txt"), "v0");
      const c0 = createCheckpoint(db, "t1", { registry: base, label: "c0", projectRoot: root, stateDir });
      logKnownOptionalCalls(db);
      await logWrite(db, root, stateDir, "a.txt", "v1");

      // Rollback must succeed and restore the file.
      const rb = await rollbackToCheckpoint(db, "t1", c0.checkpointId, { registry: base, projectRoot: root, stateDir });
      expect(rb.ok).toBe(true);
      expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("v0");

      // Re-apply write + optional calls on a second run for session restore.
      const c1 = createCheckpoint(db, "t1", { registry: base, label: "c1", projectRoot: root, stateDir });
      logKnownOptionalCalls(db);
      await logWrite(db, root, stateDir, "a.txt", "v2");

      const res = await restoreSessionToCheckpoint(db, "ses", c1.checkpointId, { registry: base, projectRoot: root, stateDir });
      expect(res!.ok).toBe(true);
      expect(res!.flags).toEqual([]);
      expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("v0");
    } finally {
      db.close();
    }
  });

  test("unknown tool logged with effectClass read is still flagged, blocks rollback, and is not skipped by collectLoggedWrites", async () => {
    const { root, stateDir } = scratch("lma-rl-unk-");
    const db = openLog(":memory:");
    try {
      const base = defaultCatalog().base;
      initSession(db);
      writeFileSync(join(root, "a.txt"), "v0");
      const c0 = createCheckpoint(db, "t1", { registry: base, label: "c0", projectRoot: root, stateDir });
      logKnownOptionalCalls(db);
      appendEvent(
        db,
        "t1",
        "tool.result",
        { tool: "gone__tool", ok: true, effectClass: "read", output: { abs: join(root, "b.txt"), path: "b.txt", postSha256: "abc" } },
        { actor: "tool" },
      );
      await logWrite(db, root, stateDir, "a.txt", "v1");

      const { writes } = collectLoggedWrites(db, ["t1"], 0, { projectRoot: root, stateDir, registry: base });
      expect(writes.size).toBe(2);

      const rb = await rollbackToCheckpoint(db, "t1", c0.checkpointId, { registry: base, projectRoot: root, stateDir });
      expect(rb.ok).toBe(false);
      expect(rb.reason).toContain("gone__tool");

      const res = await restoreSessionToCheckpoint(db, "ses", c0.checkpointId, { registry: base, projectRoot: root, stateDir });
      expect(res!.ok).toBe(true);
      expect(res!.flags!.map((f) => ({ kind: f.kind, tool: f.tool }))).toEqual([
        { kind: "irreversible", tool: "gone__tool" },
      ]);
      expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("v0");
    } finally {
      db.close();
    }
  });

  test("a built-in that is really irreversible stays flagged and blocks rollback", async () => {
    const { root, stateDir } = scratch("lma-rl-irr-");
    const db = openLog(":memory:");
    try {
      const base = defaultCatalog().base;
      initSession(db);
      writeFileSync(join(root, "a.txt"), "v0");
      const c0 = createCheckpoint(db, "t1", { registry: base, label: "c0", projectRoot: root, stateDir });
      appendEvent(
        db,
        "t1",
        "tool.result",
        { tool: "run_cmd", ok: true, effectClass: "process_spawn", reversibility: "irreversible", output: { command: "rm -rf build" } },
        { actor: "tool" },
      );

      const rb = await rollbackToCheckpoint(db, "t1", c0.checkpointId, { registry: base, projectRoot: root, stateDir });
      expect(rb.ok).toBe(false);
      expect(rb.reason).toContain("irreversible");

      const res = await restoreSessionToCheckpoint(db, "ses", c0.checkpointId, { registry: base, projectRoot: root, stateDir });
      expect(res!.ok).toBe(true);
      expect(res!.flags!.map((f) => ({ kind: f.kind, tool: f.tool }))).toEqual([
        { kind: "irreversible", tool: "run_cmd" },
      ]);
    } finally {
      db.close();
    }
  });

  test("findKnownBuiltin finds read tools in TOOLSETS and never exposes disabled tools to getTool", () => {
    const readToolsetTool: ToolDef = {
      name: "browser_snapshot",
      description: "Read-only toolset test tool.",
      inputSchema: z.strictObject({}),
      schemaVersion: 1,
      tier: "read",
      effectClass: "read",
      reversibility: "reversible",
      validate: () => null,
      run: async () => "ok",
    };
    expect(findKnownBuiltin("browser_snapshot", { "web-test": { tools: [readToolsetTool] } })).toBe(readToolsetTool);

    const base = defaultCatalog().base;
    expect(base.version).toBe(defaultRegistry().version);
    // Disabled optional built-ins are NOT callable via getTool, only found via restoreTool.
    expect(getTool(base, "skill")).toBeUndefined();
    expect(getTool(base, "history_find")).toBeUndefined();
    expect(restoreTool(base, "skill")?.tier).toBe("read");
    expect(restoreTool(base, "history_find")?.tier).toBe("read");
    expect(restoreTool(base, "guide")?.reversibility).toBe("reversible");
    expect(restoreTool(base, "gone__tool")).toBeUndefined();

    // A rebuilt registry finds them too.
    const rebuilt = effectiveRegistry(base, ["web-test"]);
    expect(rebuilt).not.toBe(base);
    expect(rebuilt.version).toBe(defaultRegistry().version);
    expect(getTool(rebuilt, "skill")).toBeUndefined();
    expect(restoreTool(rebuilt, "skill")?.tier).toBe("read");
  });
});
