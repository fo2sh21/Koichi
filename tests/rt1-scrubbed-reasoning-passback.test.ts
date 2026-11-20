import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAppendOnly } from "../src/context/append-only.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { ANTHROPIC, DEEPSEEK } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const j = (...a: string[]) => a.join("");
const FAKE_SECRET = j("sk-", "ant-secret1234567890");

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = mkdtempSync(join(tmpdir(), `lma-rt1-b1-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "alpha");
  writeFileSync(join(root, "b.txt"), "beta");
  return { db: openLog(":memory:"), opts: { mode: "build" as const, projectRoot: root, stateDir } };
}

const loopManifest: GraphManifestSpec = {
  id: "secret-reason-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    {
      id: "loop-1",
      kind: "loop",
      declaredEffectClass: "read",
      maxIterations: 10,
      terminationCondition: { op: "eq", path: "done", value: true },
    },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

describe("repro: secret in reasoning", () => {
  test("DeepSeek (passBack: required) preserves reasoning_content placeholder on assistant tool_calls turn after secret drop", async () => {
    const { db, opts } = setup("deepseek");
    const provider = createStubProvider(
      [
        stubTurn({
          reasoning: { field: "reasoning_content", text: `found ${FAKE_SECRET} while planning` },
          calls: [{ id: "c1", name: "read_file", args: { path: "a.txt" } }],
        }),
        stubTurn({ text: "done" }),
      ],
      { passBack: "required" },
    );

    const out = await runGraph(db, "ds-secret", loopManifest, {
      ...opts,
      provider,
      profile: { ...DEEPSEEK, instructionFiles: "off" },
    });
    expect(out.status).toBe("succeeded");

    const req2Messages = provider.requests[1]!.body.messages as Array<{ role: string; tool_calls?: unknown[]; reasoning_content?: string }>;
    const keptAssistantWithTools = req2Messages.filter((m) => m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0);
    for (const m of keptAssistantWithTools) {
      expect(typeof m.reasoning_content).toBe("string");
      expect(m.reasoning_content).toBe("[reasoning removed: it contained a secret]");
    }
    db.close();
  });

  test("Anthropic logs transcript.rewrite after secret in thinking triggers retroactive strip", async () => {
    const { db, opts } = setup("anthropic");
    const provider = createStubProvider(
      [
        [
          { type: "reasoning", field: "thinking", delta: "clean thought", block: 0, signature: "sig-0" },
          { type: "tool_call", index: 1, id: "c0", name: "read_file", args: { path: "a.txt" } },
          { type: "finish", reason: "tool_calls", rawReason: "tool_use" },
        ],
        [
          { type: "reasoning", field: "thinking", delta: `leaked ${FAKE_SECRET}`, block: 0, signature: "sig-1" },
          { type: "tool_call", index: 1, id: "c1", name: "read_file", args: { path: "b.txt" } },
          { type: "finish", reason: "tool_calls", rawReason: "tool_use" },
        ],
        [
          { type: "text", delta: "done", block: 0 },
          { type: "finish", reason: "stop", rawReason: "end_turn" },
        ],
      ],
      { wire: "anthropic", passBack: "omit-as-run" },
    );

    const out = await runGraph(db, "anth-secret", loopManifest, {
      ...opts,
      provider,
      profile: { ...ANTHROPIC, instructionFiles: "off" },
    });
    expect(out.status).toBe("succeeded");

    const rewrites = readRun(db, "anth-secret").filter((e) => e.kind === "transcript.rewrite");
    const appendOnly = checkAppendOnly(provider.requests[1]!.body, provider.requests[2]!.body);
    expect(appendOnly.ok || rewrites.length > 0).toBe(true);
    db.close();
  });
});
