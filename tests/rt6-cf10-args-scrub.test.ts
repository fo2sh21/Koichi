import { expect, test } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { contextExpandTool } from "../src/tools/context.ts";

test("renderSpanVerbatim scrubs call args before slicing to 300 chars", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    const secret = "SYNTH_BOUNDARY_SECRET_998877665544";
    const pad = "p".repeat(278);
    const args = { text: `${pad}${secret}` };
    const rawJson = JSON.stringify(args);
    expect(rawJson.slice(0, 300)).toContain(secret.slice(0, 12));
    expect(rawJson.slice(0, 300)).not.toContain(secret);

    appendTranscript(db, "r", [
      { source: "model", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id: "c1", idGenerated: false, name: "run_cmd", args }] } },
    ]);
    const prop = appendEvent(db, "r", "tool.proposed", { tool: "run_cmd", args }, { actor: "model" });
    const resSeq = appendEvent(db, "r", "tool.result", { tool: "run_cmd", proposalId: prop.id, ok: true, output: { stdout: "ok" } }, { actor: "kernel" }).seq;
    appendTranscript(db, "r", [{ source: "tool", item: { kind: "tool_result", toolCallId: "c1", ok: true, content: "ok" } }]);

    registerLoadedSecret(secret);
    const out = contextExpandTool.run({ handle: `s0-${resSeq + 2}` }, { projectRoot: ".", runId: "r", log: db }) as { content: string };
    expect(out.content).not.toContain(secret.slice(0, 12));
  } finally {
    db.close();
  }
});
