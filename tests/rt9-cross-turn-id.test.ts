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
import { assembleResponse } from "../src/providers/assemble.ts";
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

test("provider id reused from an earlier turn gets a suffix while fresh ids stay byte-identical", () => {
  const r = parseToolCalls({
    ...base,
    nativeCalls: [
      { index: 0, id: "reused_call_id", name: "read_file", args: { path: "a" } },
      { index: 1, id: "fresh_call_id", name: "read_file", args: { path: "b" } },
    ],
    finishReason: "tool_calls",
    usedIds: new Set(["reused_call_id"]),
  });
  expect(r.calls.map((c) => c.id)).toEqual(["reused_call_id_2", "fresh_call_id"]);
  expect(r.calls.map((c) => c.idGenerated)).toEqual([false, false]);

  const generated = parseToolCalls({
    ...base,
    nativeCalls: [{ index: 0, name: "read_file", args: { path: "a" } }],
    finishReason: "tool_calls",
    idPrefix: "call0",
    usedIds: new Set(["call0_0"]),
  });
  expect(generated.calls.map((c) => c.id)).toEqual(["call0_0_2"]);
  expect(generated.calls[0]!.idGenerated).toBe(true);
});

test("assembleResponse forwards used ids to the parser", async () => {
  async function* events(): AsyncIterable<StreamEvent> {
    yield { type: "tool_call", index: 0, id: "reused_call_id", name: "read_file", args: { path: "a" } };
    yield { type: "finish", reason: "tool_calls" };
  }
  const resp = await assembleResponse(events(), { toolNames: ["read_file"], usedIds: new Set(["reused_call_id"]) });
  expect(resp.toolCalls.map((c) => c.id)).toEqual(["reused_call_id_2"]);
});

test("cross-turn provider-reused tool_call id does not duplicate tool_use ids on the wire", async () => {
  const baseDir = mkdtempSync(join(tmpdir(), "rt9-cross-"));
  dirs.push(baseDir);
  const projectRoot = join(baseDir, "proj");
  const stateDir = join(baseDir, "state");
  mkdirSync(projectRoot);
  mkdirSync(stateDir);
  writeFileSync(join(projectRoot, "a.ts"), "export const a = 1;\n");
  const db = openLog(":memory:");
  try {
    const { registry, codeGraph } = catalogExecOpts(defaultCatalog(), effectiveCodeGraph(undefined, undefined));
    let turn = 0;
    const seenPerTurn: string[][] = [];
    const provider: Provider = {
      id: "stub",
      capabilities: { streaming: true, streamingToolCalls: true, passBack: "omit-as-run", wire: "anthropic" },
      async *send(req: CompiledRequest): AsyncIterable<StreamEvent> {
        turn++;
        const msgs = (req.body as { messages: { content?: unknown }[] }).messages;
        const ids: string[] = [];
        for (const m of msgs) {
          if (!Array.isArray(m.content)) continue;
          for (const b of m.content as { type?: string; id?: string }[]) {
            if (b.type === "tool_use" && b.id) ids.push(b.id);
          }
        }
        seenPerTurn.push(ids);
        if (turn <= 2) {
          yield { type: "tool_call", index: 0, id: "reused_call_id", name: "list_dir", args: { path: "." } };
          yield { type: "finish", reason: "tool_calls" };
          return;
        }
        yield { type: "text", delta: "done" };
        yield { type: "finish", reason: "stop" };
      },
    };
    const manifest: GraphManifestSpec = {
      id: "rt9-cross-turn",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "loop-1",
      nodes: [
        { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 5, prompt: "go", terminationCondition: { op: "eq", path: "done", value: true } },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "loop-1", to: "stop-1" }],
    };
    await runGraph(db, "rt9-cross-turn", manifest, {
      mode: "build",
      projectRoot,
      stateDir,
      registry,
      codeGraph,
      profile: localProfile("http://127.0.0.1:1", {
        wire: "anthropic",
        passBack: "omit-as-run",
        maxOutputTokens: 1024,
        governor: { effectiveWindow: 50_000, softWindow: 50_000 },
      }),
      provider,
    });
    const turn3Ids = seenPerTurn[2] ?? [];
    expect(turn3Ids.length).toBe(2);
    expect(new Set(turn3Ids).size).toBe(2);
    expect(turn3Ids).toContain("reused_call_id");
    expect(pairToolResults(liveRows(db, "rt9-cross-turn").map((r) => r.item)).droppedOrphans).toBe(0);
  } finally {
    db.close();
  }
});
