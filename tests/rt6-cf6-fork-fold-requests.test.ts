import { expect, test } from "bun:test";
import { applyStashes } from "../src/context/recall/stash.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendHandover, buildHandoverSeed } from "../src/core/handover.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { contextFoldTool, contextListTool } from "../src/tools/context.ts";

function callTool(db: ReturnType<typeof openLog>, runId: string, id: string, tool: string, args: Record<string, unknown>, output: unknown): number {
  appendTranscript(db, runId, [
    { source: "model", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id, idGenerated: false, name: tool, args }] } },
  ]);
  const prop = appendEvent(db, runId, "tool.proposed", { tool, args }, { actor: "model" });
  const seq = appendEvent(db, runId, "tool.result", { tool, proposalId: prop.id, ok: true, output }, { actor: "kernel" }).seq;
  appendTranscript(db, runId, [
    { source: "tool", item: { kind: "tool_result", toolCallId: id, ok: true, content: JSON.stringify(output) } },
  ]);
  return seq;
}

test("pending context_fold requests from before a fork cut survive on the fork", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "src");
    appendTranscript(db, "src", [{ source: "user", item: { kind: "user_text", text: "task" } }]);
    const a = callTool(db, "src", "c1", "read_file", { path: "big.ts" }, { content: "A".repeat(2000) });
    const srcCtx = { projectRoot: ".", runId: "src", log: db };
    const foldOut = contextFoldTool.run({ handle: `o${a}`, label: "big pre-fork read" }, srcCtx) as { queued: boolean };
    expect(foldOut.queued).toBe(true);
    callTool(db, "src", "c2", "context_fold", { handle: `o${a}`, label: "big pre-fork read" }, foldOut);

    const cut = appendEvent(db, "src", "checkpoint.created", { label: "POST" }, { actor: "kernel" }).seq;
    startRun(db, "fork");
    appendHandover(db, "fork", "src", buildHandoverSeed(db, "src", cut), { snapshotHash: "h", registryVersion: null }, { seq: cut });
    callTool(db, "fork", "c3", "run_cmd", { command: "echo next" }, { stdout: "next" });

    const forkCtx = { projectRoot: ".", runId: "fork", log: db };
    const listed = contextListTool.run({}, forkCtx) as { stashed?: string[] };
    const applied = applyStashes(db, "fork");

    expect({
      stashedCount: (listed.stashed ?? []).length,
      folded: applied.folded,
    }).toEqual({
      stashedCount: 1,
      folded: 1,
    });
  } finally {
    db.close();
  }
});
