import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { instructionFileEntries, readInstructionFiles } from "../src/context/instruction-files.ts";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import type { TranscriptItem } from "../src/core/transcript.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO, type DialectProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";

const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\nnotes`).join("\n");
const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe("rt2: tool-call id collisions in newestDeliveredContent and sendModelTurn", () => {
  test("a later model tool call reusing hfile0_0 does not trick instructionFileEntries into re-delivering an unchanged AGENTS.md", () => {
    const root = mkdtempSync(join(tmpdir(), "lma-r2-a9-"));
    dirs.push(root);
    writeFileSync(join(root, "AGENTS.md"), "unchanged project rules", "utf8");

    const files = readInstructionFiles(root);
    const initialEntries = instructionFileEntries([{ kind: "user_text", text: "go" }], files);
    expect(initialEntries).toHaveLength(2);

    const transcript: TranscriptItem[] = [
      { kind: "user_text", text: "go" },
      ...initialEntries.map((e) => e.item),
      {
        kind: "assistant",
        text: "checking time",
        reasoning: [],
        toolCalls: [{ id: "hfile0_0", idGenerated: false, name: "current_time", args: {} }],
      },
      {
        kind: "tool_result",
        toolCallId: "hfile0_0",
        ok: true,
        content: '{"iso":"2026-11-20T00:00:00.000Z"}',
      },
    ];

    const nextEntries = instructionFileEntries(transcript, readInstructionFiles(root));
    expect(nextEntries).toEqual([]);
  });

  test("first turn after compaction with keepTail=2 does not emit a duplicate call1_0 toolCallId", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-r2d-callid-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(root, "a.txt"), "a".repeat(7_000));
    writeFileSync(join(root, "b.txt"), "b".repeat(7_000));
    writeFileSync(join(root, "c.txt"), "c".repeat(100));

    const profile: DialectProfile = {
      ...OPENCODE_GO,
      passBack: "none",
      governor: { effectiveWindow: 12_000 },
    };

    const manifest: GraphManifestSpec = {
      id: "call-id-collision-loop",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "loop-1",
      nodes: [
        { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "loop-1", to: "stop-1" }],
    };

    const isSummary = (req: CompiledRequest) =>
      String((req.body.messages as { content?: unknown }[]).at(-1)?.content ?? "").includes("Stop working on the task");

    let modelTurn = 0;
    const provider = createStubProvider((req) => {
      if (isSummary(req)) return stubTurn({ text: SUMMARY });
      modelTurn++;
      if (modelTurn === 1) return [{ type: "text", delta: '<tool_call>{"name":"read_file","arguments":{"path":"a.txt"}}</tool_call>' }, { type: "finish", reason: "stop" }];
      if (modelTurn === 2) return [{ type: "text", delta: '<tool_call>{"name":"read_file","arguments":{"path":"b.txt"}}</tool_call>' }, { type: "finish", reason: "stop" }];
      if (modelTurn === 3) return [{ type: "text", delta: '<tool_call>{"name":"read_file","arguments":{"path":"c.txt"}}</tool_call>' }, { type: "finish", reason: "stop" }];
      return stubTurn({ text: "done" });
    });

    const db = openLog(":memory:");
    const out = await runGraph(db, "r-callid", manifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      profile,
    });
    expect(out.status).toBe("succeeded");
    expect(readRun(db, "r-callid").filter((e) => e.kind === "governor.compacted")).toHaveLength(1);

    const finalMsgs = provider.requests.at(-1)!.body.messages as {
      role: string;
      tool_calls?: { id: string }[];
      tool_call_id?: string;
    }[];
    const callIds = finalMsgs.flatMap((m) => (m.role === "assistant" ? (m.tool_calls ?? []).map((c) => c.id) : []));
    expect(callIds).toHaveLength(2);
    expect(new Set(callIds).size).toBe(callIds.length);
    db.close();
  });
});
