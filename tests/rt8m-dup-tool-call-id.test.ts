import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { openLog } from "../src/core/event-log.ts";
import { pairToolResults } from "../src/core/transcript.ts";
import { liveRows } from "../src/context/mask.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { parseToolCalls } from "../src/providers/parse-tools.ts";
import { localProfile } from "../src/providers/profiles.ts";
import type { CompiledRequest, Provider, StreamEvent } from "../src/providers/types.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { catalogExecOpts } from "../src/tools/code-graph-registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const base = { content: "", reasoningTexts: [], toolNames: ["read_file"] } as const;

test("duplicate provider tool_call id in one turn keeps both results and sends unique ids", async () => {
  const baseDir = mkdtempSync(join(tmpdir(), "rt8m-dup-id-"));
  dirs.push(baseDir);
  const root = join(baseDir, "proj");
  const state = join(baseDir, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(join(root, "alpha.txt"), "ALPHA_CONTENT\n");
  writeFileSync(join(root, "beta.txt"), "BETA_CONTENT\n");

  const db = openLog(":memory:");
  try {
    const { registry, codeGraph } = catalogExecOpts(defaultCatalog(), effectiveCodeGraph(undefined, undefined));
    const manifest: GraphManifestSpec = {
      id: "dup-id",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "loop-1",
      nodes: [
        { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 3, terminationCondition: { op: "eq", path: "done", value: true } },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "loop-1", to: "stop-1" }],
    };

    let turn = 0;
    let turn2Body = "";
    const provider: Provider = {
      id: "stub",
      capabilities: { streaming: true, streamingToolCalls: true, passBack: "omit-as-run", wire: "anthropic" },
      async *send(req: CompiledRequest): AsyncIterable<StreamEvent> {
        turn++;
        if (turn === 1) {
          yield { type: "tool_call", index: 0, id: "dup_call", name: "read_file", args: { path: "alpha.txt" } };
          yield { type: "tool_call", index: 1, id: "dup_call", name: "read_file", args: { path: "beta.txt" } };
          yield { type: "finish", reason: "tool_calls" };
          return;
        }
        turn2Body = JSON.stringify(req.body);
        yield { type: "text", delta: "done" };
        yield { type: "finish", reason: "stop" };
      },
    };

    await runGraph(db, "dup-id-1", manifest, {
      mode: "build",
      projectRoot: root,
      stateDir: state,
      registry,
      codeGraph,
      profile: localProfile("http://127.0.0.1:1", { wire: "anthropic", passBack: "omit-as-run", governor: { effectiveWindow: 200_000, softWindow: 200_000 } }),
      provider,
    });

    const live = liveRows(db, "dup-id-1").map((x) => x.item);
    const paired = pairToolResults(live);
    expect(paired.droppedOrphans).toBe(0);
    expect(turn2Body).toContain("ALPHA_CONTENT");
    expect(turn2Body).toContain("BETA_CONTENT");
  } finally {
    db.close();
  }
});

test("first duplicate keeps its id; later duplicates get deterministic suffixes", () => {
  const r = parseToolCalls({
    ...base,
    nativeCalls: [
      { index: 0, id: "dup_call", name: "read_file", args: { path: "a" } },
      { index: 1, id: "dup_call", name: "read_file", args: { path: "b" } },
      { index: 2, id: "dup_call_2", name: "read_file", args: { path: "c" } },
      { index: 3, id: "dup_call", name: "read_file", args: { path: "d" } },
    ],
    finishReason: "tool_calls",
  });
  expect(r.calls.map((c) => c.id)).toEqual(["dup_call", "dup_call_3", "dup_call_2", "dup_call_4"]);
  const again = parseToolCalls({
    ...base,
    nativeCalls: [
      { index: 0, id: "dup_call", name: "read_file", args: { path: "a" } },
      { index: 1, id: "dup_call", name: "read_file", args: { path: "b" } },
      { index: 2, id: "dup_call_2", name: "read_file", args: { path: "c" } },
      { index: 3, id: "dup_call", name: "read_file", args: { path: "d" } },
    ],
    finishReason: "tool_calls",
  });
  expect(again.calls.map((c) => c.id)).toEqual(r.calls.map((c) => c.id));
});

test("generated ids avoid provider ids and provider ids avoid generated ids; unique ids unchanged", () => {
  const providerFirst = parseToolCalls({
    ...base,
    nativeCalls: [
      { index: 0, id: "gen_1", name: "read_file", args: { path: "a" } },
      { index: 1, name: "read_file", args: { path: "b" } },
    ],
    finishReason: "tool_calls",
  });
  expect(providerFirst.calls.map((c) => c.id)).toEqual(["gen_1", "gen_1_2"]);
  expect(providerFirst.calls.map((c) => c.idGenerated)).toEqual([false, true]);

  const generatedFirst = parseToolCalls({
    ...base,
    nativeCalls: [
      { index: 0, name: "read_file", args: { path: "a" } },
      { index: 1, id: "gen_0", name: "read_file", args: { path: "b" } },
    ],
    finishReason: "tool_calls",
  });
  expect(generatedFirst.calls.map((c) => c.id)).toEqual(["gen_0", "gen_0_2"]);
  expect(generatedFirst.calls.map((c) => c.idGenerated)).toEqual([true, false]);

  const unique = parseToolCalls({
    ...base,
    nativeCalls: [
      { index: 0, id: "call_a", name: "read_file", args: { path: "a" } },
      { index: 1, id: "call_b", name: "read_file", args: { path: "b" } },
    ],
    finishReason: "tool_calls",
  });
  expect(unique.calls.map((c) => c.id)).toEqual(["call_a", "call_b"]);
});

test("broken calls participate in dedupe and capped long ids stay unique within 64 chars", () => {
  const long = "z".repeat(120);
  const r = parseToolCalls({
    ...base,
    nativeCalls: [
      { index: 0, id: long, name: "read_file", args: { path: "a" } },
      { index: 1, id: long + "y", name: "read_file", args: "{bad" },
      { index: 2, id: long, name: "read_file", args: { path: "c" } },
    ],
    finishReason: "tool_calls",
  });
  const ids = [...r.calls.map((c) => c.id), ...r.broken.map((b) => b.id)];
  expect(new Set(ids).size).toBe(3);
  for (const id of ids) expect(id.length).toBeLessThanOrEqual(64);
  expect(r.calls[0]!.id).toBe(long.slice(0, 64));
  expect(r.broken[0]!.idGenerated).toBe(false);
});
