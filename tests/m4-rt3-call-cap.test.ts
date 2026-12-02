import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { closeIndexServices } from "../src/index/services.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";
import { scripted } from "./scripted-provider.ts";

const dirs: string[] = [];
afterAll(async () => {
  await closeIndexServices();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Payload = Record<string, unknown>;

describe("the run_script call cap (#163)", () => {
  test("the 201st inner call is refused in the script and logged as a script refusal", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-m4rt3-cap-")));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), `export const a = 1;\n`);
    const db = openLog(":memory:");
    const runId = `m4rt3c-${Math.random().toString(36).slice(2, 8)}`;
    const code = [
      "let lastErr = 'none';",
      "for (let i = 0; i < 201; i++) {",
      "  try { await tools.current_time({}); }",
      "  catch (e) { lastErr = String(e.message).slice(0, 120); break; }",
      "}",
      "text('lastErr=' + lastErr);",
    ].join("\n");
    const provider = scripted([
      { proposals: [{ tool: "run_script", args: { code } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const cg = effectiveCodeGraph(undefined, undefined);
    const out = await runGraph(db, runId, buildReActGraph({ id: runId, tier: "direct", prompt: "x", verify: { verifierKind: "effects_hash" } }), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      alwaysAllow: true,
      codeGraph: cg,
      registry: codeGraphRegistry(cg),
    });
    try {
      expect(out.status).toBe("succeeded");
      const last = JSON.stringify(provider.requests.at(-1) ?? null);
      expect(last).toContain("lastErr=");
      expect(last).not.toContain("lastErr=none");
      const events = readRun(db, runId);
      const payloads = (kind: string): Payload[] =>
        events.filter((e) => e.kind === kind).map((e) => JSON.parse(e.payload) as Payload);
      const proposed = payloads("tool.proposed").filter((p) => p.tool === "current_time");
      const denied = payloads("tool.denied").filter((p) => p.tool === "current_time");
      expect(proposed).toHaveLength(201);
      expect(denied).toMatchObject([{ tool: "current_time", caller: { kind: "script" } }]);
      expect(verifyProjections(db, runId).ok).toBe(true);
    } finally {
      db.close();
    }
  });
});
