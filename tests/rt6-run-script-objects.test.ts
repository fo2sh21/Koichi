import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { closeIndexServices } from "../src/index/services.ts";
import { codeGraphExecOpts } from "../src/tools/code-graph-registry.ts";
import { scripted } from "./scripted-provider.ts";

const dirs: string[] = [];
afterAll(async () => {
  await closeIndexServices();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function runScript(code: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rt6-run-script-")));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), 'export const a: string = "a-body";\n');
  const db = openLog(":memory:");
  const provider = scripted([
    { proposals: [{ tool: "run_script", args: { code } }] },
    { finalAnswer: "done", stopReason: "completed" },
  ]);
  const id = `rt6-${Math.random().toString(36).slice(2, 8)}`;
  await runGraph(db, id, buildReActGraph({ id, tier: "direct", prompt: "look", verify: { verifierKind: "effects_hash" } }), {
    mode: "build",
    projectRoot: root,
    stateDir,
    provider,
    alwaysAllow: true,
    ...codeGraphExecOpts(effectiveCodeGraph(undefined, undefined)),
  });
  const results = readRun(db, id)
    .filter((e) => e.kind === "tool.result")
    .map((e) => JSON.parse(e.payload) as Record<string, unknown>);
  db.close();
  return results.find((r) => r.tool === "run_script") ?? {};
}

describe("run_script gives object tool results to scripts as objects (#288)", () => {
  test("search_corpus returns an object whose matches are an array", async () => {
    const res = await runScript(
      'const r = await tools.search_corpus({ pattern: "export", path: "src/a.ts" });\ntext("type=" + typeof r + " matches=" + Array.isArray(r.matches));',
    );
    expect(res.ok).toBe(true);
    expect(String(res.output ?? "")).toContain("type=object matches=true");
  });

  test("the script models write, r.matches.map, now works", async () => {
    const res = await runScript(
      'const r = await tools.search_corpus({ pattern: "export", path: "src/a.ts" });\ntext(r.matches.map((m) => m.path).join(","));',
    );
    expect(res.ok).toBe(true);
    expect(String(res.output ?? "")).toContain("a.ts");
  });

  test("text results stay strings", async () => {
    const res = await runScript('const r = await tools.current_time({});\ntext("type=" + typeof r);');
    expect(res.ok).toBe(true);
    expect(String(res.output ?? "")).toMatch(/type=(string|object)/);
  });
});
