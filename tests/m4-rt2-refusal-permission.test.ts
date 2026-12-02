import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { mergePermissions } from "../src/gateway/permissions/config.ts";
import { DEFAULT_TABLE } from "../src/gateway/permissions/table.ts";
import { closeIndexServices } from "../src/index/services.ts";
import { codeGraphExecOpts } from "../src/tools/code-graph-registry.ts";
import { scripted } from "./scripted-provider.ts";

const dirs: string[] = [];
afterAll(async () => {
  await closeIndexServices();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("script refusals log like direct denials (#161)", () => {
  test("a refusal from the run_script pre-check carries the permission that refused it", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-m4rt2-refusal-")));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
    const db = openLog(":memory:");
    const id = `m4rt2r-${Math.random().toString(36).slice(2, 8)}`;
    const provider = scripted([
      { proposals: [{ tool: "run_script", args: { code: `try { await tools.read_file({ path: "src/a.ts" }); } catch { text("refused"); }` } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    try {
      await runGraph(db, id, buildReActGraph({ id, tier: "direct", prompt: "x", verify: { verifierKind: "effects_hash" } }), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
        alwaysAllow: false,
        approvalsAllow: ["run_script"],
        permissions: mergePermissions(DEFAULT_TABLE, { build: { readProject: "ask" } }, undefined),
        ...codeGraphExecOpts(effectiveCodeGraph(undefined, undefined)),
      });
      const denied = readRun(db, id)
        .filter((e) => e.kind === "tool.denied")
        .map((e) => JSON.parse(e.payload) as Record<string, unknown>);
      expect(denied).toHaveLength(1);
      expect(denied[0]).toMatchObject({ tool: "read_file", caller: { kind: "script" } });
      expect(denied[0]!.permission).toBeDefined();
    } finally {
      db.close();
    }
  });
});
