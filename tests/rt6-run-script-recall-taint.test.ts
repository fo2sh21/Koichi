import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { scriptToolNames } from "../src/codemode/profile.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { CONTEXT_TOOLS } from "../src/tools/context.ts";
import type { ToolDef } from "../src/tools/contracts.ts";
import { HISTORY_TOOLS } from "../src/tools/history.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { runScriptTool } from "../src/tools/run_script.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const stubWebFetch: ToolDef = {
  name: "web_fetch",
  description: "Stub external fetch.",
  inputSchema: z.strictObject({ url: z.string() }),
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  taintsOutput: true,
  validate: () => null,
  run: () => ({ body: "UNTRUSTED_EXTERNAL_PROMPT_INJECTION" }),
};

function makeProject() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rt6-recall-taint-")));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "ok.txt"), "SAFE_FILE\n");
  return { root, stateDir };
}

function seqOfTool(db: ReturnType<typeof openLog>, runId: string, tool: string): number {
  const ev = readRun(db, runId).find((e) => e.kind === "tool.result" && e.payload.includes(`"tool":"${tool}"`));
  if (!ev) throw new Error(`no tool.result for ${tool}`);
  return ev.seq;
}

test("recall tools refuse tainted events inside run_script and label them external outside", async () => {
  const { root, stateDir } = makeProject();
  const reg = createRegistry([stubWebFetch, readFileTool, runScriptTool, ...HISTORY_TOOLS, ...CONTEXT_TOOLS]);
  expect(scriptToolNames(reg)).not.toContain("web_fetch");

  const db = openLog(":memory:");
  try {
    const id = "rt6-taint-1";
    const provider = createStubProvider((_req, turn) => {
      if (turn === 0) {
        return stubTurn({
          calls: [
            { id: "c1", name: "web_fetch", args: { url: "https://example.invalid" } },
            { id: "c2", name: "read_file", args: { path: "ok.txt" } },
          ],
        });
      }
      const webSeq = seqOfTool(db, id, "web_fetch");
      const readSeq = seqOfTool(db, id, "read_file");
      if (turn === 1) {
        return stubTurn({
          calls: [
            {
              id: "s1",
              name: "run_script",
              args: { code: `const r = await tools.history_find({ text: "UNTRUSTED_EXTERNAL_PROMPT_INJECTION" }); text(JSON.stringify(r));` },
            },
          ],
        });
      }
      if (turn === 2) {
        return stubTurn({
          calls: [{ id: "s2", name: "run_script", args: { code: `await tools.context_expand({ handle: "o${webSeq}" });` } }],
        });
      }
      if (turn === 3) {
        return stubTurn({
          calls: [{ id: "s3", name: "run_script", args: { code: `await tools.history_expand({ seq: ${webSeq} });` } }],
        });
      }
      if (turn === 4) {
        return stubTurn({
          calls: [{ id: "s4", name: "run_script", args: { code: `const r = await tools.context_expand({ handle: "o${readSeq}" }); text(r.content);` } }],
        });
      }
      if (turn === 5) {
        return stubTurn({
          calls: [
            { id: "d1", name: "history_expand", args: { seq: webSeq } },
            { id: "d2", name: "context_expand", args: { handle: `o${webSeq}` } },
          ],
        });
      }
      return stubTurn({ text: "done" });
    });

    const out = await runGraph(db, id, buildReActGraph({ id, tier: "direct", prompt: "x", verify: { verifierKind: "effects_hash" } }), {
      mode: "build",
      projectRoot: root,
      stateDir,
      alwaysAllow: true,
      registry: reg,
      provider,
    });
    expect(out.status).toBe("succeeded");

    const scriptResults = out.events
      .filter((e) => e.kind === "tool.result" && e.payload.includes('"tool":"run_script"'))
      .map((e) => JSON.parse(e.payload) as { ok: boolean; error?: string; output?: string });
    expect(scriptResults).toHaveLength(4);
    for (let i = 0; i < 3; i++) {
      expect({ i, ...scriptResults[i] }).toMatchObject({ ok: false, error: expect.stringContaining("directly") });
    }
    expect(scriptResults[3]!.ok).toBe(true);
    expect(scriptResults[3]!.output).toContain("SAFE_FILE");

    const byId = new Map(
      projectedTranscript(db, id)
        .filter((r) => r.item_kind === "tool_result" && r.tool_call_id !== null)
        .map((r) => [r.tool_call_id!, r.source]),
    );
    expect(byId.get("c1")).toBe("external");
    expect(byId.get("c2")).toBe("tool");
    expect(byId.get("d1")).toBe("external");
    expect(byId.get("d2")).toBe("external");
  } finally {
    db.close();
  }
});
