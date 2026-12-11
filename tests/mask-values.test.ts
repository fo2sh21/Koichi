import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { liveRows, maskTranscript } from "../src/context/mask.ts";

type Db = ReturnType<typeof openLog>;
const opened: { db: Db; dir: string }[] = [];
afterAll(() => {
  for (const { db, dir } of opened) {
    try {
      db.close();
    } catch {}
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function setup(runId: string): Db {
  const dir = mkdtempSync(join(tmpdir(), `lma-mask-values-${process.pid}-${runId}-${Date.now()}-`));
  const db = openLog(join(dir, "log.db"));
  opened.push({ db, dir });
  startRun(db, runId);
  return db;
}

function probeOutput(): string {
  const lines: string[] = [];
  for (let i = 0; i < 40; i++) {
    lines.push(`[t+${String(i).padStart(4, "0")}.${i % 10}s] heartbeat ok rss=${150 + i}MB gc_pauses=${i % 9} conns=${40 + (i % 7)} backlog=${20 + (i % 11)}`);
  }
  lines.push("[t+0038.1s] gc sample p50_latency_ms=555");
  lines.push("[t+0052.2s] worker-1 sample error_rate=0.020");
  lines.push("[t+0067.7s] worker-3 sample queue_depth=6773");
  return lines.join("\n");
}

describe("mask keeps one-shot run_cmd values", () => {
  test("run_cmd stub lists values printed once; read_file stub is unchanged", () => {
    const db = setup("values");
    const wrapped = JSON.stringify({ exitCode: 0, output: probeOutput() });
    appendTranscript(db, "values", [{ source: "user", item: { kind: "user_text", text: "go" } }]);
    appendTranscript(db, "values", [
      { source: "model", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id: "c1", idGenerated: false, name: "run_cmd", args: { command: "bun run probe" } }] } },
      { source: "tool", item: { kind: "tool_result", toolCallId: "c1", ok: true, content: wrapped } },
    ]);
    appendTranscript(db, "values", [
      { source: "model", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id: "c2", idGenerated: false, name: "read_file", args: { path: "a.txt" } }] } },
      { source: "tool", item: { kind: "tool_result", toolCallId: "c2", ok: true, content: `body\n${"y".repeat(2000)}` } },
    ]);
    const out = maskTranscript(db, "values", { keepTurns: 0, minChars: 500 });
    expect(out?.plan.masked).toBe(2);
    const items = liveRows(db, "values").map((r) => r.item);
    const run = items.find((i) => i.kind === "tool_result" && i.toolCallId === "c1") as { content: string };
    const read = items.find((i) => i.kind === "tool_result" && i.toolCallId === "c2") as { content: string };
    expect(run.content).toContain("Values printed once: p50_latency_ms=555, error_rate=0.020, queue_depth=6773.");
    expect(run.content.startsWith("Output of run_cmd hidden to save context")).toBe(true);
    expect(read.content).toBe(`Output of read_file hidden to save context (${`body\n${"y".repeat(2000)}`.length} characters, succeeded). Run the call again if you need it.`);
    expect(read.content).not.toContain("Values printed once");
  });
});
