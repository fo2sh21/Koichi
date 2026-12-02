import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphExecutorOptions } from "../src/graph/engine/types.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { closeIndexServices } from "../src/index/services.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";
import type { ToolDef } from "../src/tools/contracts.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { scripted } from "./scripted-provider.ts";

const dirs: string[] = [];
afterAll(async () => {
  await closeIndexServices();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Payload = Record<string, unknown>;

async function run(turns: Parameters<typeof scripted>[0], extra: Partial<GraphExecutorOptions> = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-run-script-kernel-")));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  for (const n of ["a", "b"]) writeFileSync(join(root, "src", `${n}.ts`), `export const ${n} = "${n}-body";\n`);
  const db = openLog(":memory:");
  const provider = scripted(turns);
  const id = `rsk-${Math.random().toString(36).slice(2, 8)}`;
  const cg = effectiveCodeGraph(undefined, undefined);
  const out = await runGraph(db, id, buildReActGraph({ id, tier: "direct", prompt: "x", verify: { verifierKind: "effects_hash" } }), {
    mode: "build",
    projectRoot: root,
    stateDir,
    provider,
    alwaysAllow: true,
    codeGraph: cg,
    registry: codeGraphRegistry(cg),
    ...extra,
  });
  const events = readRun(db, id);
  const results = events.filter((e) => e.kind === "tool.result").map((e) => JSON.parse(e.payload) as Payload);
  return { out, db, id, events, results, last: JSON.stringify(provider.requests.at(-1) ?? null) };
}

describe("run_script inside the run kernel", () => {
  test("an inner read repeating a direct read neither pauses the run nor drops the rest of the batch", async () => {
    const { out, db, id, events, results, last } = await run(
      [
        { proposals: [{ tool: "read_file", args: { path: "src/a.ts" } }] },
        {
          proposals: [
            { tool: "run_script", args: { code: `await tools.read_file({ path: "src/a.ts" });\ntext("TAIL-MARKER");` } },
            { tool: "read_file", args: { path: "src/b.ts" } },
          ],
        },
        { finalAnswer: "done", stopReason: "completed" },
      ],
      { repeatedCallWarn: 10, repeatedCallPause: 2 },
    );
    try {
      expect(out.status).toBe("succeeded");
      expect(events.some((e) => e.kind === "run.paused")).toBe(false);
      expect(results.filter((r) => r.tool === "read_file" && r.caller === undefined)).toHaveLength(2);
      expect(results.find((r) => r.tool === "run_script")?.ok).not.toBe(false);
      expect(last).toContain("TAIL-MARKER");
      expect(verifyProjections(db, id).ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test("progress made by inner calls keeps the inactivity watchdog from tripping on the script", async () => {
    const slow: ToolDef = {
      name: "slow_read",
      description: "Slow read for tests.",
      inputSchema: z.object({}).strict(),
      schemaVersion: 1,
      tier: "read",
      validate: () => null,
      run: async () => {
        await new Promise((r) => setTimeout(r, 150));
        return "slow-ok";
      },
    };
    const cg = effectiveCodeGraph(undefined, undefined);
    const { out, db, last } = await run(
      [
        { proposals: [{ tool: "run_script", args: { code: `for (let i = 0; i < 5; i++) await tools.slow_read({});\ntext("all-slow-done");` } }] },
        { finalAnswer: "done", stopReason: "completed" },
      ],
      { registry: createRegistry([...codeGraphRegistry(cg).tools.values(), slow]), inactivityWatchdogMs: 500 },
    );
    try {
      expect(out.status).toBe("succeeded");
      expect(last).toContain("all-slow-done");
    } finally {
      db.close();
    }
  });
});
