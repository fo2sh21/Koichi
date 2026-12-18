import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const manifest: GraphManifestSpec = {
  id: "rtA-length",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

// da1b674aa9817b99-t1-fold-1 events 7630 -> 7634: a finish=length reply of 32,768 reasoning tokens, no text, no tool call;
// the next request grew from 47,699 to 80,476 input tokens and carried no note about the cut-off.
async function run() {
  const base = mkdtempSync(join(tmpdir(), "lma-rtA-len-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  writeFileSync(join(root, "a.txt"), "alpha");
  const runaway = "We need continue. Need determine Part7 correct. ".repeat(2000);
  const provider = createStubProvider(
    [
      stubTurn({ reasoning: { field: "reasoning_content", text: runaway }, finish: "length", usage: { inputTokens: 47699, outputTokens: 32768 } as never }),
      stubTurn({ text: "done" }),
    ],
    { passBack: "required" },
  );
  const db = openLog(":memory:");
  await runGraph(db, "rtA-len", manifest, { mode: "build", projectRoot: root, stateDir, provider, profile: { ...OPENCODE_GO, instructionFiles: "off" } });
  return { provider, runawayLen: runaway.length };
}

test("a length-truncated reply with no text and no tool call is not passed back whole", async () => {
  const { provider, runawayLen } = await run();
  expect(provider.requests.length).toBeGreaterThanOrEqual(2);
  const msgs = provider.requests[1]!.body.messages as Array<{ role: string; content?: unknown; reasoning_content?: string }>;
  const resent = msgs.reduce((n, m) => n + (m.reasoning_content?.length ?? 0), 0);
  expect(resent).toBeLessThan(runawayLen);
}, 30000);

test("the model is told its previous reply hit the output limit", async () => {
  const { provider } = await run();
  const msgs = provider.requests[1]!.body.messages as Array<{ role: string; content?: unknown }>;
  const lastUser = [...msgs].reverse().find((m) => m.role === "user");
  expect(JSON.stringify(lastUser?.content ?? "")).toMatch(/limit|cut off|truncat/i);
}, 30000);
