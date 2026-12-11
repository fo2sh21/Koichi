import { describe, expect, test } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendHandover, buildHandoverSeed } from "../src/core/handover.ts";
import { liveRows, maskTranscript } from "../src/context/mask.ts";
import { fullOutputResolver } from "../src/context/fold/full-output.ts";
import { valueFacts } from "../src/context/fold/value-facts.ts";
import { spill } from "../src/context/spill.ts";
import { foldRunCmd } from "../src/tools/run_cmd/exec.ts";
import { call, userSays } from "./recall-helpers.ts";

const FOLD_MARKER_RE = /\.\.\. \[\d+ chars omitted\] \.\.\./;
const EXPECTED = "Values printed once: p50_latency_ms=555, error_rate=0.020, queue_depth=6773.";

function heartbeat(i: number): string {
  return `[t+${String(i).padStart(4, "0")}.${i % 10}s] heartbeat ok rss=${150 + (i % 50)}MB conns=${40 + (i % 7)} backlog=${20 + (i % 11)}`;
}

function longOutput(): string {
  const lines: string[] = ["[t+0000.0s] boot ok build_ms=12 rss=150MB conns=40"];
  for (let i = 1; i < 400; i++) {
    if (i === 200) {
      lines.push("[t+0200.1s] gc sample p50_latency_ms=555");
      lines.push("[t+0200.2s] worker-1 sample error_rate=0.020");
      lines.push("[t+0200.3s] worker-3 sample queue_depth=6773");
    }
    if (i === 250) lines.push("[t+0250.0s] rebuild ok build_ms=45 rss=160MB conns=41");
    lines.push(heartbeat(i));
  }
  return lines.join("\n");
}

function cappedOutput(): string {
  const lines: string[] = ["[t+0000.0s] boot ok rss=150MB conns=40"];
  for (let i = 1; i < 400; i++) {
    if (i === 200) for (let k = 0; k < 12; k++) lines.push(`[t+0200.${k}s] sample cap_${String.fromCharCode(97 + k)}=${101 + k}`);
    lines.push(heartbeat(i));
  }
  return lines.join("\n");
}

function stubFor(db: ReturnType<typeof openLog>, runId: string, id: string): string {
  const item = liveRows(db, runId).map((r) => r.item).find((i) => i.kind === "tool_result" && i.toolCallId === id) as { content: string };
  return item.content;
}

describe("mask recovers one-shot values hidden by shortening", () => {
  test("fold-shortened content: stub lists middle values, repeated head key excluded", () => {
    const db = openLog(":memory:");
    startRun(db, "fold");
    userSays(db, "fold", "go");
    const result = { exitCode: 0, output: longOutput() };
    const content = JSON.stringify(foldRunCmd(result, 8000));
    expect(content).toMatch(FOLD_MARKER_RE);
    expect(content).not.toContain("p50_latency_ms=555");
    call(db, "fold", "c1", "run_cmd", { command: "bun run probe" }, result, content);
    const out = maskTranscript(db, "fold", { keepTurns: 0, minChars: 500 });
    expect(out?.plan.masked).toBe(1);
    const stub = stubFor(db, "fold", "c1");
    expect(stub).toContain(EXPECTED);
    expect(stub).not.toContain("build_ms");
    db.close();
  });

  test("spill-banner-shortened content: stub lists middle values", () => {
    const db = openLog(":memory:");
    startRun(db, "spill");
    userSays(db, "spill", "go");
    const result = { exitCode: 0, output: longOutput() };
    const content = spill(JSON.stringify(result), "0".repeat(64));
    expect(content).toContain("[output spilled: ");
    expect(content).not.toContain("p50_latency_ms=555");
    call(db, "spill", "c1", "run_cmd", { command: "bun run probe" }, result, content);
    const out = maskTranscript(db, "spill", { keepTurns: 0, minChars: 500 });
    expect(out?.plan.masked).toBe(1);
    expect(stubFor(db, "spill", "c1")).toContain(EXPECTED);
    db.close();
  });

  test("middle with 12 distinct one-shot keys lists exactly 8", () => {
    const db = openLog(":memory:");
    startRun(db, "cap");
    userSays(db, "cap", "go");
    const result = { exitCode: 0, output: cappedOutput() };
    call(db, "cap", "c1", "run_cmd", { command: "bun run probe" }, result, JSON.stringify(foldRunCmd(result, 8000)));
    maskTranscript(db, "cap", { keepTurns: 0, minChars: 500 });
    const stub = stubFor(db, "cap", "c1");
    const listed = stub.slice(stub.indexOf("Values printed once: ") + "Values printed once: ".length, stub.lastIndexOf(".")).split(", ");
    expect(listed.length).toBe(8);
    expect(stub).toContain("cap_a=101");
    expect(stub).not.toContain("cap_i=");
    db.close();
  });

  test("unshortened output keeps the exact previous stub", () => {
    const db = openLog(":memory:");
    startRun(db, "short");
    userSays(db, "short", "go");
    const output = ["probe ok alpha=1 beta=2 gamma=3", ...Array.from({ length: 12 }, (_, i) => heartbeat(i))].join("\n");
    const content = JSON.stringify({ exitCode: 0, output });
    expect(content).not.toMatch(FOLD_MARKER_RE);
    expect(content).not.toContain("[output spilled: ");
    call(db, "short", "c1", "run_cmd", { command: "bun run probe" }, { exitCode: 0, output }, content);
    maskTranscript(db, "short", { keepTurns: 0, minChars: 500 });
    const facts = valueFacts((JSON.parse(content) as { output: string }).output);
    const expected = `Output of run_cmd hidden to save context (${content.length} characters, succeeded). Run the call again if you need it. Values printed once: ${facts.join(", ")}.`;
    expect(stubFor(db, "short", "c1")).toBe(expected);
    db.close();
  });

  test("forked run: middle values resolve through the source run", () => {
    const db = openLog(":memory:");
    startRun(db, "src");
    userSays(db, "src", "fix the week parser");
    const result = { exitCode: 0, output: longOutput() };
    call(db, "src", "c1", "run_cmd", { command: "bun run probe" }, result, JSON.stringify(foldRunCmd(result, 8000)));
    const cut = appendEvent(db, "src", "checkpoint.created", { label: "POST" }, { actor: "kernel" }).seq;
    call(db, "src", "c9", "run_cmd", { command: "after cut" }, { exitCode: 0, output: "after" });
    startRun(db, "fork");
    appendHandover(db, "fork", "src", buildHandoverSeed(db, "src", cut), { snapshotHash: "h", registryVersion: null }, { seq: cut });
    userSays(db, "fork", "continue");
    const out = maskTranscript(db, "fork", { keepTurns: 0, minChars: 500 });
    expect(out?.plan.masked).toBe(1);
    expect(stubFor(db, "fork", "c1")).toContain(EXPECTED);
    db.close();
  });

  test("fullOutputResolver returns undefined for an unknown toolCallId", () => {
    const db = openLog(":memory:");
    startRun(db, "empty");
    userSays(db, "empty", "hi");
    expect(fullOutputResolver(db, "empty")("nope")).toBeUndefined();
    db.close();
  });
});
