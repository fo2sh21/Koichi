import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { readDbBlob } from "../src/core/db-blobs.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { projectedTranscript, verifyProjections } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { SPILL_THRESHOLD } from "../src/context/spill.ts";
import { resolveOutputBudget } from "../src/graph/engine/tool-result.ts";
import type { RunContext } from "../src/graph/engine/run-context.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { OPENCODE_GO, type DialectProfile } from "../src/providers/profiles.ts";
import type { GovernorSettings } from "../src/context/governor.ts";
import type { ToolDef } from "../src/tools/contracts.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { auditRun, replayRun } from "../src/runtime/cli.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = join(tmpdir(), `lma-fold-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { db: openLog(":memory:"), root, stateDir };
}

const loop = (): GraphManifestSpec => ({
  id: "fold-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

function makeTool(name: string, output: unknown, fold?: ToolDef["fold"]): ToolDef {
  return {
    name,
    description: `test tool ${name}`,
    inputSchema: z.strictObject({}),
    schemaVersion: 1,
    tier: "read",
    validate: () => null,
    ...(fold ? { fold } : {}),
    run: async () => output,
  };
}

const profile = (governor: GovernorSettings): DialectProfile => ({ ...OPENCODE_GO, passBack: "none", governor });

function toolResultItem(db: ReturnType<typeof openLog>, runId: string, callId: string) {
  const items = projectedTranscript(db, runId).map((r) => loadTranscriptItem(db, r.blob_ref));
  const found = items.find((i) => i.kind === "tool_result" && i.toolCallId === callId);
  if (!found || found.kind !== "tool_result") throw new Error(`missing tool_result ${callId}`);
  return found;
}

function toolResultEvent(db: ReturnType<typeof openLog>, runId: string) {
  const ev = readRun(db, runId).find((e) => e.kind === "tool.result");
  if (!ev) throw new Error("missing tool.result event");
  return JSON.parse(ev.payload) as Record<string, unknown>;
}

describe("tool output fold", () => {
  test("a tool with fold and a large result: the transcript item is folded, the event keeps the full output", async () => {
    const { db, root, stateDir } = setup("fold");
    const output = { content: "x".repeat(12_000), id: "full-output-check" };
    expect(JSON.stringify(output).length).toBeGreaterThan(SPILL_THRESHOLD);
    const fold: ToolDef["fold"] = (result) => ({ content: "FOLDED" });
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "c1", name: "big_fold", args: {} }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "fold-1", loop(), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      registry: createRegistry([makeTool("big_fold", output, fold)]),
    });
    expect(out.status).toBe("succeeded");
    expect(toolResultItem(db, "fold-1", "c1").content).toBe(JSON.stringify({ content: "FOLDED" }));
    expect(toolResultEvent(db, "fold-1").output).toEqual(output);
  });

  test("a tool without fold falls through to spill exactly as before", async () => {
    const { db, root, stateDir } = setup("nofold");
    const output = { content: "y".repeat(12_000), bytes_read: 12_000 };
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "c1", name: "big_plain", args: {} }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "fold-2", loop(), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      registry: createRegistry([makeTool("big_plain", output)]),
    });
    expect(out.status).toBe("succeeded");
    const content = toolResultItem(db, "fold-2", "c1").content;
    const parsed = JSON.parse(content) as { content: string };
    expect(parsed.content.startsWith("[output spilled: ")).toBe(true);
    expect(parsed.content).toContain("y".repeat(10));
    expect(parsed.content).toContain("output was truncated");
    const ref = (db.query("SELECT hash FROM blob_store").all() as { hash: string }[]).map((r) => r.hash).find((h) => readDbBlob(db, h).toString("utf8").includes("y".repeat(100)));
    if (!ref) throw new Error("missing spilled blob");
    expect(readDbBlob(db, ref).toString("utf8")).toContain("y".repeat(100));
  });

  test("a secret inside a large result is scrubbed before fold sees it", async () => {
    const { db, root, stateDir } = setup("secret");
    const secret = ["sk-ant-", "0123456789abcdef"].join("");
    const output = { content: `token ${secret} ` + "z".repeat(12_000) };
    const seen: unknown[] = [];
    const fold: ToolDef["fold"] = (result) => {
      seen.push(result);
      return { content: "FOLDED-SECRET" };
    };
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "c1", name: "big_secret", args: {} }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "fold-3", loop(), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      registry: createRegistry([makeTool("big_secret", output, fold)]),
    });
    expect(out.status).toBe("succeeded");
    expect(seen.length).toBe(1);
    const foldedInput = JSON.stringify(seen[0]);
    expect(foldedInput).not.toContain(secret);
    expect(foldedInput).toContain("[REDACTED:VALUE]");
    expect(toolResultItem(db, "fold-3", "c1").content).not.toContain(secret);
  });

  test("the budget follows tools.outputBudget and the profile effectiveWindow", async () => {
    const mid = { content: "m".repeat(5_000) };
    const midText = JSON.stringify(mid);
    expect(midText.length).toBeGreaterThan(4_000);
    expect(midText.length).toBeLessThan(SPILL_THRESHOLD);
    const fold: ToolDef["fold"] = () => ({ content: "FOLDED-BUDGET" });
    const runOnce = async (name: string, opts: { profile?: DialectProfile; toolsOutputBudget?: number }) => {
      const { db, root, stateDir } = setup(name);
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "c1", name: "big_budget", args: {} }] }),
        stubTurn({ text: "done" }),
      ]);
      const out = await runGraph(db, name, loop(), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
        registry: createRegistry([makeTool("big_budget", mid, fold)]),
        ...(opts.profile ? { profile: opts.profile } : {}),
        ...(opts.toolsOutputBudget !== undefined ? { toolsOutputBudget: opts.toolsOutputBudget } : {}),
      });
      expect(out.status).toBe("succeeded");
      return toolResultItem(db, name, "c1").content;
    };
    expect(await runOnce("fold-4a", { profile: profile({ effectiveWindow: 10_000 }) })).toBe(midText);
    expect(await runOnce("fold-4b", {})).toBe(midText);
    expect(await runOnce("fold-4c", { toolsOutputBudget: 1_000 })).toBe(JSON.stringify({ content: "FOLDED-BUDGET" }));
    const rc = (opts: object) => ({ opts }) as RunContext;
    expect(resolveOutputBudget(rc({}))).toBe(8_000);
    expect(resolveOutputBudget(rc({ toolsOutputBudget: 1_000 }))).toBe(1_000);
    expect(resolveOutputBudget(rc({ profile: profile({ effectiveWindow: 10_000 }) }))).toBe(8_000);
    expect(resolveOutputBudget(rc({ toolsOutputBudget: 50_000, profile: profile({ effectiveWindow: 10_000 }) }))).toBe(8_000);
    expect(resolveOutputBudget(rc({ toolsOutputBudget: 50_000, profile: profile({ effectiveWindow: 100_000 }) }))).toBe(40_000);
    expect(resolveOutputBudget(rc({ toolsOutputBudget: 1_000, profile: profile({ effectiveWindow: 10_000 }) }))).toBe(1_000);
    expect(resolveOutputBudget(rc({ toolsOutputBudget: 100_000, profile: profile({ effectiveWindow: 1_000_000 }) }))).toBe(
      100_000,
    );
  });

  test("a throwing fold falls back to elision", async () => {
    const { db, root, stateDir } = setup("throw");
    const output = { content: "w".repeat(12_000) };
    const fold: ToolDef["fold"] = () => {
      throw new Error("boom");
    };
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "c1", name: "big_throw", args: {} }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "fold-5", loop(), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      registry: createRegistry([makeTool("big_throw", output, fold)]),
    });
    expect(out.status).toBe("succeeded");
    expect(JSON.parse(toolResultItem(db, "fold-5", "c1").content).content.startsWith("[output spilled: ")).toBe(true);
  });

  test("auditRun and replayRun pass for a run with folded results", async () => {
    const { db, root, stateDir } = setup("audit");
    const output = { content: "v".repeat(12_000) };
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "c1", name: "big_audit", args: {} }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "fold-6", loop(), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      registry: createRegistry([makeTool("big_audit", output, (result) => ({ content: "FOLDED-AUDIT" }))]),
    });
    expect(out.status).toBe("succeeded");
    expect(auditRun(db, "fold-6", stateDir, defaultRegistry()).ok).toBe(true);
    expect(verifyProjections(db, "fold-6").ok).toBe(true);
    expect(replayRun(db, "fold-6").status).toBe(out.status);
    db.close();
  });

  test("results under the budget are byte-identical to today and never reach fold", async () => {
    const { db, root, stateDir } = setup("small");
    const objOutput = { content: "small object output", bytes_read: 19 };
    const strOutput = "small string output";
    let foldCalls = 0;
    const fold: ToolDef["fold"] = (result) => {
      foldCalls++;
      return { content: "SHOULD-NOT-FOLD" };
    };
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "c1", name: "small_obj", args: {} }] }),
      stubTurn({ calls: [{ id: "c2", name: "small_str", args: {} }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "fold-7", loop(), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      registry: createRegistry([makeTool("small_obj", objOutput, fold), makeTool("small_str", strOutput, fold)]),
    });
    expect(out.status).toBe("succeeded");
    expect(foldCalls).toBe(0);
    expect(toolResultItem(db, "fold-7", "c1").content).toBe(JSON.stringify(objOutput));
    expect(toolResultItem(db, "fold-7", "c2").content).toBe(strOutput);
  });
});
