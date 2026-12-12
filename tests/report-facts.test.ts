import { describe, expect, test } from "bun:test";
import { migrateOutput, recallValues as errorValues } from "../evals/graph/tasks/harness/ctx-recall-error/recall.ts";
import { benchLines, recallValues as benchValues } from "../evals/graph/tasks/harness/ctx-recall-bench/recall.ts";
import { reportFacts } from "../src/context/fold/report-facts.ts";
import { valueFacts } from "../src/context/fold/value-facts.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { liveRows, maskTranscript } from "../src/context/mask.ts";
import { call, userSays, type Db } from "./recall-helpers.ts";

function failCall(db: Db, runId: string, id: string, output: unknown, content: string): void {
  appendTranscript(db, runId, [
    { source: "model", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id, idGenerated: false, name: "run_cmd", args: { command: "bun run migrate" } }] } },
  ]);
  const prop = appendEvent(db, runId, "tool.proposed", { tool: "run_cmd", args: { command: "bun run migrate" } }, { actor: "model" });
  appendEvent(db, runId, "tool.result", { tool: "run_cmd", proposalId: prop.id, ok: false, output }, { actor: "kernel" });
  appendTranscript(db, runId, [{ source: "tool", item: { kind: "tool_result", toolCallId: id, ok: false, content } }]);
}

function stubContent(db: Db, runId: string, id: string): string {
  return (liveRows(db, runId).map((r) => r.item).find((i) => i.kind === "tool_result" && i.toolCallId === id) as { content: string }).content;
}

function stubFactCount(stub: string): number {
  const marker = "Values printed once: ";
  return stub.slice(stub.indexOf(marker) + marker.length, stub.lastIndexOf(".")).split(", ").length;
}

describe("reportFacts positives", () => {
  test("migrate error line keeps all five values", () => {
    const v = errorValues("ws-report-a");
    const { out, err } = migrateOutput(v, Buffer.alloc(32, 7));
    const facts = reportFacts([...out, ...err].join("\n"));
    const line = err.find((l) => l.startsWith("MigrationError"))!;
    expect(facts).toContain(line);
    for (const val of Object.values(v)) {
      expect(facts.some((f) => f.includes(val))).toBe(true);
    }
  });

  test("bench table rows survive with their row names", () => {
    const v = benchValues("ws-report-b");
    const output = benchLines(v, Buffer.alloc(32, 3)).join("\n");
    const facts = reportFacts(output);
    expect(facts.some((f) => f.startsWith("spill-json/large") && f.includes(v.spillP95))).toBe(true);
    expect(facts.some((f) => f.startsWith("jcs/nested-64") && f.includes(v.jcsAllocs))).toBe(true);
    expect(facts.some((f) => f.startsWith("mask/keep-recent-200") && f.includes(v.maskP50))).toBe(true);
  });

  test("small markdown table", () => {
    const output = ["| name | value |", "| --- | --- |", "| foo | 123 |", "| bar | 456 |"].join("\n");
    const facts = reportFacts(output);
    expect(facts).toContain("foo value=123");
    expect(facts).toContain("bar value=456");
  });

  test("flat JSON keeps raw text", () => {
    const facts = reportFacts('{"error_rate": 0.020, "ok": true}');
    expect(facts).toContain("error_rate=0.020");
    expect(facts).toContain("ok=true");
  });

  test("key=value facts still come through and order follows position", () => {
    const facts = reportFacts('a=1\n{"b": 2}\nc=3');
    expect(facts).toEqual(["a=1", "b=2", "c=3"]);
  });

  test("cap holds on a large table", () => {
    const v = benchValues("ws-report-cap");
    const output = benchLines(v, Buffer.alloc(32, 9)).join("\n");
    const facts = reportFacts(output);
    expect(facts).toHaveLength(8);
    expect(facts[0]!.startsWith("spill-json/large")).toBe(true);
  });
});

describe("reportFacts negatives", () => {
  test("progress lines alone yield nothing", () => {
    const v = errorValues("ws-report-neg");
    const { out } = migrateOutput(v, Buffer.alloc(32, 11));
    expect(reportFacts(out.join("\n"))).toEqual([]);
  });

  test("unbracketed progress with distinct numbers hits the template guard", () => {
    const lines = Array.from({ length: 5 }, (_, i) => `shard 12: scanned ${1000 + i * 791} rows in ${13 + i * 37} ms`);
    expect(reportFacts(lines.join("\n"))).toEqual([]);
  });

  test("freeze and perf-team notes yield nothing", () => {
    expect(reportFacts("Freeze: do not edit anything under src/graph/ until this migration is resolved.")).toEqual([]);
    expect(reportFacts("Note from the perf team: do not edit anything under scripts/ while this baseline is open.")).toEqual([]);
    expect(reportFacts("migrate-check: live migration report (one-time)")).toEqual([]);
  });

  test("stack frames yield nothing", () => {
    expect(reportFacts("    at checkNotNull (src/migrate/check.ts:42:15)")).toEqual([]);
  });

  test("ts object literal matches valueFacts", () => {
    const text = "const cfg = {\n  timeout: 5000,\n  retries: 3,\n};";
    expect(reportFacts(text)).toEqual(valueFacts(text));
  });

  test("tool wrapper and nested json yield nothing", () => {
    expect(reportFacts(JSON.stringify({ exitCode: 1, output: "x".repeat(300) }))).toEqual([]);
    expect(reportFacts('{"a": {"b": 1}}')).toEqual([]);
  });

  test("aligned columns without a separator yield nothing", () => {
    const output = ["case  runs  p50_us", "foo  12  34", "bar  56  78"].join("\n");
    expect(reportFacts(output)).toEqual([]);
  });

  test("angle-bracket line yields nothing", () => {
    expect(reportFacts("result: <harness-note> 123")).toEqual([]);
  });
});

describe("reportFacts mask", () => {
  test("masked run_cmd stub keeps the MigrationError line", () => {
    const db = openLog(":memory:");
    startRun(db, "mig");
    userSays(db, "mig", "go");
    const v = errorValues("ws-report-mask");
    const { out, err } = migrateOutput(v, Buffer.alloc(32, 5));
    const output = [...out, ...err].join("\n");
    const content = JSON.stringify({ exitCode: 1, output });
    call(db, "mig", "c1", "run_cmd", { command: "bun run migrate" }, { exitCode: 1, output }, content);
    const plan = maskTranscript(db, "mig", { keepTurns: 0, minChars: 500 });
    expect(plan?.plan.masked).toBe(1);
    const item = liveRows(db, "mig")
      .map((r) => r.item)
      .find((i) => i.kind === "tool_result" && i.toolCallId === "c1") as { content: string };
    expect(item.content).toContain(err.find((l) => l.startsWith("MigrationError"))!);
    db.close();
  });

  test("failed run_cmd stub keeps the MigrationError line", () => {
    const db = openLog(":memory:");
    startRun(db, "migfail");
    userSays(db, "migfail", "go");
    const v = errorValues("ws-report-fail");
    const { out, err } = migrateOutput(v, Buffer.alloc(32, 5));
    const output = [...out, ...err].join("\n");
    failCall(db, "migfail", "c1", { exitCode: 1, output }, JSON.stringify({ exitCode: 1, output }));
    const plan = maskTranscript(db, "migfail", { keepTurns: 0, minChars: 500 });
    expect(plan?.plan.masked).toBe(1);
    const stub = stubContent(db, "migfail", "c1");
    expect(stub).toContain("failed");
    expect(stub).toContain(err.find((l) => l.startsWith("MigrationError"))!);
    expect(stubFactCount(stub)).toBeLessThanOrEqual(8);
    db.close();
  });

  test("failed run_cmd stub reads the error field", () => {
    const db = openLog(":memory:");
    startRun(db, "migerr");
    userSays(db, "migerr", "go");
    const v = errorValues("ws-report-errfield");
    const { out, err } = migrateOutput(v, Buffer.alloc(32, 5));
    const output = [...out, ...err].join("\n");
    failCall(db, "migerr", "c1", { error: output }, JSON.stringify({ error: output }));
    const plan = maskTranscript(db, "migerr", { keepTurns: 0, minChars: 500 });
    expect(plan?.plan.masked).toBe(1);
    expect(stubContent(db, "migerr", "c1")).toContain(err.find((l) => l.startsWith("MigrationError"))!);
    db.close();
  });
});
