import { describe, expect, test, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createCheckpoint, rollbackToCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { collectLoggedWrites } from "../src/core/store/logged-writes.ts";
import { restoreSessionToCheckpoint } from "../src/core/store/user-restore.ts";
import { alwaysAsks } from "../src/daemon/sessions/session-allow-rule.ts";
import { isSerialTool } from "../src/graph/engine/batch-plan.ts";
import { createToolCatalog } from "../src/tools/catalog.ts";
import type { ToolDef } from "../src/tools/contracts.ts";
import { defaultRegistry, getTool, type ToolRegistry } from "../src/tools/registry.ts";
import { effectiveRegistry } from "../src/tools/toolsets.ts";

const tempDirs: string[] = [];
afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function makeWorkspace(prefix: string) {
  const base = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function makeMcpTool(name = "github__list_issues", defHash = "hash1"): ToolDef {
  const [server, tool] = name.split("__");
  return {
    name,
    mcp: { server: server!, tool: tool!, defHash },
    description: "List issues from GitHub.",
    inputSchema: z.strictObject({ repo: z.string().optional() }),
    schemaVersion: 1,
    tier: "opaque",
    effectClass: "opaque",
    reversibility: "irreversible",
    taintsOutput: true,
    classifyRange: ["opaque"],
    classify: () => ({
      effectClass: "opaque",
      readOnly: false,
      grantKey: `${name}#${defHash}`,
      outsideWrite: false,
      runsProjectCode: false,
    }),
    validate: () => null,
    run: async () => ({ ok: true }),
  };
}

function withHidden(base: ToolRegistry, hiddenTool: ToolDef): ToolRegistry {
  return Object.freeze({
    ...base,
    hidden: (name: string) => (name === hiddenTool.name ? hiddenTool : undefined),
  });
}

describe("hidden tool carry-over across registry rebuilds", () => {
  test("effectiveRegistry preserves hidden with an active toolset without changing version or tools", () => {
    const serverTool = makeMcpTool();
    const base = defaultRegistry();
    const regWithHidden = withHidden(base, serverTool);

    expect(regWithHidden.version).toBe(base.version);
    expect(regWithHidden.tools.has(serverTool.name)).toBe(false);
    expect(Object.hasOwn(regWithHidden.byName, serverTool.name)).toBe(false);
    expect(getTool(regWithHidden, serverTool.name)).toBe(serverTool);

    const rebuilt = effectiveRegistry(regWithHidden, ["web-test"]);
    expect(rebuilt).not.toBe(regWithHidden);
    expect(rebuilt.version).toBe(base.version);
    expect(rebuilt.tools.has(serverTool.name)).toBe(false);
    expect(Object.hasOwn(rebuilt.byName, serverTool.name)).toBe(false);
    expect(getTool(rebuilt, serverTool.name)).toBe(serverTool);
  });

  test("withSkill, withGuide, forCodeGraph, and createToolCatalog preserve hidden", () => {
    const serverTool = makeMcpTool();
    const regWithHidden = withHidden(defaultRegistry(), serverTool);
    const catalog = createToolCatalog(regWithHidden);

    const skilled = catalog.withSkill(regWithHidden, true);
    expect(skilled).not.toBe(regWithHidden);
    expect(skilled.tools.has(serverTool.name)).toBe(false);
    expect(getTool(skilled, serverTool.name)).toBe(serverTool);

    const guided = catalog.withGuide(skilled, true);
    expect(guided).not.toBe(skilled);
    expect(guided.tools.has(serverTool.name)).toBe(false);
    expect(getTool(guided, serverTool.name)).toBe(serverTool);

    const cg = catalog.forCodeGraph({ enabled: true, outlineFirstRead: false });
    expect(cg).not.toBe(regWithHidden);
    expect(cg.tools.has(serverTool.name)).toBe(false);
    expect(getTool(cg, serverTool.name)).toBe(serverTool);

    const addedDef: ToolDef = {
      name: "extra_local_tool",
      added: true,
      description: "A test added tool.",
      inputSchema: z.strictObject({}),
      schemaVersion: 1,
      tier: "read",
      effectClass: "read",
      validate: () => null,
      run: async () => "ok",
    };
    const extendedCatalog = createToolCatalog(regWithHidden, [addedDef]);
    expect(extendedCatalog.base.tools.has(serverTool.name)).toBe(false);
    expect(getTool(extendedCatalog.base, serverTool.name)).toBe(serverTool);
    expect(extendedCatalog.base.tools.has("extra_local_tool")).toBe(true);
  });

  test("getTool still returns built-in tools normally", () => {
    const reg = withHidden(defaultRegistry(), makeMcpTool());
    expect(getTool(reg, "read_file")?.name).toBe("read_file");
    expect(getTool(reg, "no_such_tool")).toBeUndefined();
  });

  test("alwaysAsks returns true for unknown tools and server tools, false for read_file", () => {
    const serverTool = makeMcpTool();
    const reg = withHidden(defaultRegistry(), serverTool);
    expect(alwaysAsks(reg, undefined, { tool: "no_such_old_tool", args: {} })).toBe(true);
    expect(alwaysAsks(reg, undefined, { tool: serverTool.name, args: {} })).toBe(true);
    expect(alwaysAsks(reg, undefined, { tool: "read_file", args: { path: "a.txt" } })).toBe(false);
  });

  test("isSerialTool treats hidden server tools and unknown tools as serial", () => {
    const serverTool = makeMcpTool();
    const reg = withHidden(defaultRegistry(), serverTool);
    expect(isSerialTool(reg, serverTool.name)).toBe(true);
    expect(isSerialTool(reg, "no_such_tool")).toBe(true);
    expect(isSerialTool(reg, "read_file")).toBe(false);
  });

  test("collectLoggedWrites does not skip an unknown tool even if logged as read", () => {
    const { root, stateDir } = makeWorkspace("lma-mcp-lw-");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      const abs = join(root, "x.txt");
      appendEvent(
        db,
        "r1",
        "tool.result",
        { tool: "removed_tool", ok: true, effectClass: "read", output: { abs, path: "x.txt", postSha256: "abc" } },
        { actor: "tool" },
      );
      const { writes } = collectLoggedWrites(db, ["r1"], 0, { projectRoot: root, stateDir, registry: defaultRegistry() });
      expect(writes.size).toBe(1);
    } finally {
      db.close();
    }
  });

  test("rollbackToCheckpoint blocks on unknown tools and hidden server tools in old logs", async () => {
    const { root, stateDir } = makeWorkspace("lma-mcp-rb-");
    const serverTool = makeMcpTool();
    const reg = withHidden(defaultRegistry(), serverTool);
    const db = openLog(":memory:");
    try {
      writeFileSync(join(root, "a.txt"), "v0");
      startRun(db, "r1");
      const c1 = createCheckpoint(db, "r1", { registry: reg, label: "c1", projectRoot: root, stateDir });
      appendEvent(db, "r1", "tool.result", { tool: "old_removed_tool", ok: true }, { actor: "tool" });
      const unknownRb = await rollbackToCheckpoint(db, "r1", c1.checkpointId, { registry: reg, projectRoot: root, stateDir });
      expect(unknownRb.ok).toBe(false);
      expect(unknownRb.reason).toContain("irreversible");

      startRun(db, "r2");
      const c2 = createCheckpoint(db, "r2", { registry: reg, label: "c2", projectRoot: root, stateDir });
      appendEvent(db, "r2", "tool.result", { tool: serverTool.name, ok: true }, { actor: "tool" });
      const mcpRb = await rollbackToCheckpoint(db, "r2", c2.checkpointId, { registry: reg, projectRoot: root, stateDir });
      expect(mcpRb.ok).toBe(false);
      expect(mcpRb.reason).toContain("irreversible");
    } finally {
      db.close();
    }
  });

  test("restoreSessionToCheckpoint flags hidden server tools as opaque and unknown tools as irreversible", async () => {
    const { root, stateDir } = makeWorkspace("lma-mcp-ur-");
    const serverTool = makeMcpTool();
    const reg = withHidden(defaultRegistry(), serverTool);
    const db = openLog(":memory:");
    try {
      startRun(db, "ses");
      startRun(db, "t1");
      db.exec("INSERT INTO proj_session_runs(run_id, turn_run_id, turn) VALUES ('ses', 't1', 1)");
      writeFileSync(join(root, "a.txt"), "v0");
      const c0 = createCheckpoint(db, "t1", { registry: reg, label: "c0", projectRoot: root, stateDir });
      appendEvent(db, "t1", "tool.result", { tool: serverTool.name, ok: true }, { actor: "tool" });
      appendEvent(db, "t1", "tool.result", { tool: "old_removed_tool", ok: true }, { actor: "tool" });
      appendEvent(db, "t1", "tool.result", { tool: "read_file", ok: true }, { actor: "tool" });

      const res = await restoreSessionToCheckpoint(db, "ses", c0.checkpointId, { registry: reg, projectRoot: root, stateDir });
      expect(res!.ok).toBe(true);
      expect(res!.flags!.map((f) => ({ kind: f.kind, tool: f.tool }))).toEqual([
        { kind: "opaque", tool: serverTool.name },
        { kind: "irreversible", tool: "old_removed_tool" },
      ]);
    } finally {
      db.close();
    }
  });
});
