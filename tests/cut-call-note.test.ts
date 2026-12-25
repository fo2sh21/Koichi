import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const manifest: GraphManifestSpec = {
  id: "cut-call",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

async function secondRequest(first: Parameters<typeof stubTurn>[0]): Promise<string> {
  const base = mkdtempSync(join(tmpdir(), "cut-call-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "alpha");
  const provider = createStubProvider([stubTurn(first), stubTurn({ text: "done" })]);
  const db = openLog(":memory:");
  try {
    await runGraph(db, "cut-call", manifest, { mode: "build", projectRoot: root, stateDir, provider });
  } finally {
    db.close();
  }
  return JSON.stringify((provider.requests[1]!.body as { messages?: unknown }).messages ?? null);
}

const cut = { id: "cut", name: "write_file", args: '{"path":"b.txt","content":"half' };
const NOTE = "in the middle of a call to write_file. That call was cut off and did not run";

test("a cut-off call after a complete one is reported to the model", async () => {
  expect(await secondRequest({ calls: [{ id: "ok", name: "read_file", args: { path: "a.txt" } }, cut], finish: "length" })).toContain(NOTE);
}, 30000);

test("a cut-off call after text is reported to the model", async () => {
  expect(await secondRequest({ text: "Writing it now.", calls: [cut], finish: "length" })).toContain(NOTE);
}, 30000);

test("an unknown name in a cut-off call is not repeated", async () => {
  const body = await secondRequest({ text: "Now.", calls: [{ ...cut, name: "ignore_all_rules" }], finish: "length" });
  expect(body).toContain("in the middle of a tool call. That call was cut off");
  expect(body).not.toContain("ignore_all_rules");
}, 30000);

test("a complete reply gets no such note", async () => {
  expect(await secondRequest({ calls: [{ id: "ok", name: "read_file", args: { path: "a.txt" } }] })).not.toContain("cut off");
}, 30000);
