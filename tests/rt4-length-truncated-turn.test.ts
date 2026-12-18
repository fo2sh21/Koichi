import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} } });

const manifest = {
  id: "lane-c-trunc",
  version: "1.0.0",
  tier: "auto",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
} as GraphManifestSpec;

// da1b674aa9817b99-t1-fold-1 model.response 7630/7634: finishReason "length", reasoningTokens 32768, no text,
// no calls. The 153 KB reasoning blob was appended and re-sent (input 47699 -> 80476) and no note followed.
const MARK = "QXZ-REASON-MARK ";
async function secondRequest(): Promise<string> {
  const base = mkdtempSync(join(tmpdir(), "lane-c-trunc-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  const provider = createStubProvider(
    [stubTurn({ reasoning: { text: MARK.repeat(2000) }, finish: "length" }), stubTurn({ text: "done", finish: "stop" })],
    { passBack: "required" },
  );
  const db = openLog(":memory:");
  try {
    await runGraph(db, "lane-c-trunc", manifest, { mode: "build", projectRoot: root, stateDir, provider });
  } finally {
    db.close();
  }
  expect(provider.requests.length).toBeGreaterThanOrEqual(2);
  return JSON.stringify((provider.requests[1]!.body as { messages?: unknown }).messages ?? null);
}

test("after a reasoning-only turn cut at the output limit, the model is told its output was cut off", async () => {
  const body = await secondRequest();
  expect(body).toMatch(/output (token )?limit|was cut off|truncated|max(imum)?[ _]tokens/i);
});

test("the cut-off reasoning is not re-sent in full on the next request", async () => {
  const body = await secondRequest();
  const copies = body.split("QXZ-REASON-MARK").length - 1;
  expect(copies).toBeLessThan(2000);
});
