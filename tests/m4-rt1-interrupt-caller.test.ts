import { test, expect, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openLog, readRun } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { codeGraphRegistry, codeGraphExecOpts } from "../src/tools/code-graph-registry.ts";
import { createRegistry } from "../src/tools/registry.ts";
import type { ToolDef } from "../src/tools/contracts.ts";
import { closeIndexServices } from "../src/index/services.ts";
import { scripted } from "./scripted-provider.ts";

const dirs: string[] = [];
afterAll(async () => {
  await closeIndexServices();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test("results written on interrupt for an in-flight inner call keep the script caller (#159)", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-m4rt1-interrupt-")));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), `export function aFn() {\n  return "a-body";\n}\n`);
  const ac = new AbortController();
  let n = 0;
  const slow: ToolDef = {
    name: "slow_read",
    description: "Slow read for tests.",
    inputSchema: z.object({}).strict(),
    schemaVersion: 1,
    tier: "read",
    validate: () => null,
    run: async () => {
      if (++n === 3) ac.abort();
      await new Promise((r) => setTimeout(r, 150));
      return `slow ${n}`;
    },
  };
  const cg = effectiveCodeGraph(undefined, undefined);
  const registry = createRegistry([...codeGraphRegistry(cg).tools.values(), slow]);
  const db = openLog(":memory:");
  try {
    const code = `for (let i = 0; i < 20; i++) await tools.slow_read({});`;
    const provider = scripted([
      { proposals: [{ tool: "run_script", args: { code } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const id = `m4rt1i-${Math.random().toString(36).slice(2, 8)}`;
    const out = await runGraph(db, id, buildReActGraph({ id, tier: "direct", prompt: "look", verify: { verifierKind: "effects_hash" } }), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      alwaysAllow: true,
      codeGraph: cg,
      registry,
      signal: ac.signal,
    });
    expect(out.status).toBe("interrupted");
    await new Promise((r) => setTimeout(r, 400));
    const events = readRun(db, id);
    const results = events.filter((e) => {
      try {
        const p = JSON.parse(e.payload) as Record<string, unknown>;
        return e.kind === "tool.result" && p.tool === "slow_read";
      } catch { return false; }
    });
    expect(results.length).toBeGreaterThan(0);
    const missing = results
      .filter((e) => {
        const p = JSON.parse(e.payload) as Record<string, unknown>;
        return (p.caller as { kind?: string } | undefined)?.kind !== "script";
      })
      .map((e) => `${e.kind}:${JSON.parse(e.payload).reason ?? JSON.stringify(JSON.parse(e.payload).ok)}`);
    expect(missing).toEqual([]);
    expect(verifyProjections(db, id).ok).toBe(true);
  } finally {
    db.close();
  }
});
