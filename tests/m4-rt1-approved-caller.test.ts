import { test, expect, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { codeGraphExecOpts } from "../src/tools/code-graph-registry.ts";
import { closeIndexServices } from "../src/index/services.ts";
import { scripted } from "./scripted-provider.ts";

const dirs: string[] = [];
afterAll(async () => {
  await closeIndexServices();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test("every inner call event, approvals included, carries the script caller (#158)", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-m4rt1-approved-")));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), `export function aFn() {\n  return "a-body";\n}\n`);
  const db = openLog(":memory:");
  try {
    const code = `const b = await tools.read_file({ path: "src/a.ts" });\ntext("got " + String(b).includes("a-body"));`;
    const provider = scripted([
      { proposals: [{ tool: "run_script", args: { code } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const id = `m4rt1a-${Math.random().toString(36).slice(2, 8)}`;
    const out = await runGraph(db, id, buildReActGraph({ id, tier: "direct", prompt: "look", verify: { verifierKind: "effects_hash" } }), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      alwaysAllow: true,
      ...codeGraphExecOpts(effectiveCodeGraph(undefined, undefined)),
    });
    expect(out.status).toBe("succeeded");
    const events = readRun(db, id);
    const inner = events.filter((e) => {
      try {
        const p = JSON.parse(e.payload) as Record<string, unknown>;
        return p.tool === "read_file";
      } catch { return false; }
    });
    expect(inner.length).toBeGreaterThan(0);
    const missing = inner
      .filter((e) => {
        const p = JSON.parse(e.payload) as Record<string, unknown>;
        return (p.caller as { kind?: string } | undefined)?.kind !== "script";
      })
      .map((e) => e.kind);
    expect(missing).toEqual([]);
    expect(verifyProjections(db, id).ok).toBe(true);
  } finally {
    db.close();
  }
});
