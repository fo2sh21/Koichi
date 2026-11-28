import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, finishRun, openLog, setRunStatus, startRun } from "../../src/core/event-log.ts";
import type { SqlDb } from "../../src/core/sqlite.ts";
import { readEventsByRun, readRunStatuses, resolveTarget } from "../../src/runtime/doctor/load.ts";
import { runCli } from "../../src/runtime/cli.ts";
import { runDoctorChecks } from "../../src/runtime/doctor/checks.ts";
import { runDoctorOnDb, runDoctorCommand } from "../../src/runtime/doctor/cmd.ts";

function openDb(): { db: SqlDb; path: string } {
  const path = join(mkdtempSync(join(tmpdir(), "lma-doctor-")), "h.db");
  return { db: openLog(path), path };
}

function propose(db: SqlDb, runId: string, _id: number, tool: string, args: unknown): void {
  appendEvent(db, runId, "tool.proposed", { nodeId: "n1", tool, args }, { actor: "model" });
}

function resultOk(db: SqlDb, runId: string, tool: string, proposalId: number, output: unknown): void {
  appendEvent(db, runId, "tool.result", { nodeId: "n1", proposalId, tool, ok: true, output }, { actor: "tool" });
}

function resultErr(db: SqlDb, runId: string, tool: string, proposalId: number, error: string): void {
  appendEvent(db, runId, "tool.result", { nodeId: "n1", proposalId, tool, ok: false, error }, { actor: "tool" });
}

function completeRun(db: SqlDb, runId: string, summary: string): void {
  setRunStatus(db, runId, "approved", "kernel");
  setRunStatus(db, runId, "running", "kernel");
  finishRun(db, runId, "run.completed", { summary }, "succeeded", { actor: "kernel" });
}

function pauseUnverified(db: SqlDb, runId: string): void {
  setRunStatus(db, runId, "approved", "kernel");
  setRunStatus(db, runId, "running", "kernel");
  finishRun(
    db,
    runId,
    "run.paused",
    { reason: "awaiting-ask", question: "Run has unverified active effects; pass humanApprovalId to confirm", unverifiedEventIds: [7] },
    "paused",
    { actor: "kernel" },
  );
}
function proposalIdOf(db: SqlDb, runId: string, seq: number): number {
  const row = db.query("SELECT id FROM events WHERE run_id = ? AND kind = 'tool.proposed' ORDER BY seq ASC LIMIT 1 OFFSET ?").get(runId, seq) as { id: number };
  return row.id;
}

function checkAll(db: SqlDb, runIds: string[]) {
  const eventsByRun = readEventsByRun(db, runIds);
  const runStatuses = readRunStatuses(db, runIds);
  return runDoctorChecks({ sessionId: null, runIds, eventsByRun, runStatuses, sessionMeta: null });
}

describe("doctor blank-output", () => {
  test("crlf symptom is an error", () => {
    const { db } = openDb();
    startRun(db, "r1");
    propose(db, "r1", 1, "run_cmd", { command: "x" });
    propose(db, "r1", 2, "run_cmd", { command: "x" });
    resultOk(db, "r1", "run_cmd", proposalIdOf(db, "r1", 0), { exitCode: 0, output: "hello" });
    resultOk(db, "r1", "run_cmd", proposalIdOf(db, "r1", 1), { exitCode: 0, output: "\n\n\n" });
    const { findings } = checkAll(db, ["r1"]);
    const blank = findings.filter((f) => f.code === "blank-output");
    expect(blank.length).toBe(1);
    expect(blank[0]!.level).toBe("error");
    const out = runDoctorOnDb(db, process.cwd(), "r1", false);
    expect(out.exitCode).toBe(1);
  });

  test("quiet command alone is not an error", () => {
    const { db } = openDb();
    startRun(db, "r1");
    propose(db, "r1", 1, "run_cmd", { command: "true" });
    resultOk(db, "r1", "run_cmd", proposalIdOf(db, "r1", 0), { exitCode: 0, output: "" });
    const { findings } = checkAll(db, ["r1"]);
    expect(findings.some((f) => f.level === "error")).toBe(false);
  });
});

describe("doctor repeat-call and tool-error", () => {
  test("3 identical proposals warn", () => {
    const { db } = openDb();
    startRun(db, "r1");
    propose(db, "r1", 1, "read_file", { path: "a.txt" });
    propose(db, "r1", 2, "read_file", { path: "a.txt" });
    propose(db, "r1", 3, "read_file", { path: "a.txt" });
    const { findings } = checkAll(db, ["r1"]);
    const rep = findings.filter((f) => f.code === "repeat-call");
    expect(rep.length).toBe(1);
    expect(rep[0]!.level).toBe("warn");
  });

  test("failed results group by tool and error", () => {
    const { db } = openDb();
    startRun(db, "r1");
    propose(db, "r1", 1, "run_cmd", { command: "bad" });
    propose(db, "r1", 2, "run_cmd", { command: "bad" });
    resultErr(db, "r1", "run_cmd", proposalIdOf(db, "r1", 0), "boom");
    resultErr(db, "r1", "run_cmd", proposalIdOf(db, "r1", 1), "boom");
    const { findings } = checkAll(db, ["r1"]);
    const errs = findings.filter((f) => f.code === "tool-error");
    expect(errs.length).toBe(1);
    expect(errs[0]!.message).toContain("2x");
  });
});

describe("doctor probe-files and unverified", () => {
  test("write then delete warns", () => {
    const { db } = openDb();
    startRun(db, "r1");
    propose(db, "r1", 1, "write_file", { path: "tmp.txt", content: "x" });
    propose(db, "r1", 2, "delete_path", { path: "tmp.txt" });
    const { findings } = checkAll(db, ["r1"]);
    expect(findings.filter((f) => f.code === "probe-files").length).toBe(1);
  });

  test("completed run without Unverified line warns; none value passes", () => {
    const clean = openDb();
    startRun(clean.db, "r1");
    completeRun(clean.db, "r1", "did stuff");
    expect(checkAll(clean.db, ["r1"]).findings.filter((f) => f.code === "no-unverified-line").length).toBe(1);

    const ok = openDb();
    startRun(ok.db, "r1");
    completeRun(ok.db, "r1", "did stuff\nUnverified: none");
    expect(checkAll(ok.db, ["r1"]).findings.filter((f) => f.code === "no-unverified-line").length).toBe(0);
  });

  test("paused unverified run warns unverified-card and errors not-completed", () => {
    const { db } = openDb();
    startRun(db, "r1");
    pauseUnverified(db, "r1");
    const { findings } = checkAll(db, ["r1"]);
    expect(findings.filter((f) => f.code === "unverified-card").length).toBe(1);
    const nc = findings.filter((f) => f.code === "not-completed");
    expect(nc.length).toBe(1);
    expect(nc[0]!.level).toBe("error");
  });
});

describe("doctor totals and target resolution", () => {
  test("totals add up tokens, cached usage and cost", () => {
    const { db } = openDb();
    startRun(db, "r1");
    appendEvent(db, "r1", "model.response", { usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 40, reasoningTokens: 2 } }, { actor: "kernel", tokensIn: 100, tokensOut: 10, costUsd: 0.001 });
    appendEvent(db, "r1", "model.response", { usage: { inputTokens: 50, outputTokens: 5 } }, { actor: "kernel", tokensIn: 50, tokensOut: 5, costUsd: 0.002 });
    const { totals } = checkAll(db, ["r1"]);
    expect(totals.modelCalls).toBe(2);
    expect(totals.tokensIn).toBe(150);
    expect(totals.tokensOut).toBe(15);
    expect(totals.tokensCached).toBe(40);
    expect(totals.tokensReasoning).toBe(2);
    expect(Math.abs(totals.costUsd - 0.003) < 1e-9).toBe(true);
  });

  test("a paused session container run is not flagged", () => {
    const { db } = openDb();
    const root = mkdtempSync(join(tmpdir(), "lma-docroot-"));
    startRun(db, "s1");
    appendEvent(db, "s1", "session.created", { projectRoot: root, mode: "build", title: "t", model: "m" }, { actor: "kernel" });
    setRunStatus(db, "s1", "approved", "kernel");
    setRunStatus(db, "s1", "running", "kernel");
    setRunStatus(db, "s1", "paused", "kernel");
    startRun(db, "t1");
    appendEvent(db, "s1", "session.turn_started", { runId: "t1", turn: 1 }, { actor: "kernel" });
    completeRun(db, "t1", "done\nUnverified: none");
    const out = runDoctorOnDb(db, root, undefined, true) as { exitCode: number; output: { findings: { code: string }[] } };
    expect(out.output.findings.map((f) => f.code)).not.toContain("not-completed");
    expect(out.exitCode).toBe(0);
  });

  test("no id picks latest session; unknown id exits 2", () => {
    const { db } = openDb();
    const root = mkdtempSync(join(tmpdir(), "lma-docroot-"));
    startRun(db, "s1");
    appendEvent(db, "s1", "session.created", { projectRoot: root, mode: "build", title: "t", model: "m" }, { actor: "kernel" });
    startRun(db, "t1");
    appendEvent(db, "s1", "session.turn_started", { runId: "t1", turn: 1 }, { actor: "kernel" });
    const target = resolveTarget(db, undefined, root);
    expect(target.sessionId).toBe("s1");
    expect(target.runIds).toEqual(["s1", "t1"]);
    const missing = runDoctorOnDb(db, root, "nope", false);
    expect(missing.exitCode).toBe(2);
  });

  test("source file is byte-identical after doctor runs through the cli", async () => {
    const { db, path } = openDb();
    startRun(db, "r1");
    propose(db, "r1", 1, "read_file", { path: "a.txt" });
    db.close();
    const before = readFileSync(path);
    const text = await runCli(["doctor", "r1", "--db", path]);
    const json = await runCli(["doctor", "r1", "--json", "--db", path]);
    expect(text.exitCode).toBe(0);
    expect(json.exitCode).toBe(0);
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  test("json shape has stable keys", () => {
    const { db } = openDb();
    startRun(db, "r1");
    completeRun(db, "r1", "done\nUnverified: none");
    const out = runDoctorOnDb(db, process.cwd(), "r1", true) as { exitCode: number; output: Record<string, unknown> };
    expect(out.exitCode).toBe(0);
    expect(Object.keys(out.output)).toEqual(["sessionId", "runIds", "totals", "findings"]);
    const findings = out.output.findings as { level: string; code: string; message: string; eventIds: number[] }[];
    for (const f of findings) expect(Object.keys(f)).toEqual(["level", "code", "message", "eventIds"]);
  });

  test("global flags pass through to the run target", () => {
    const { db } = openDb();
    startRun(db, "r1");
    propose(db, "r1", 1, "read_file", { path: "a.txt" });
    const out = runDoctorCommand(["--db", "ignored", "--project-root", "ignored", "r1"], { db, projectRoot: process.cwd() }) as {
      exitCode: number;
      output: string;
    };
    expect(out.exitCode).toBe(0);
    expect(out.output).toContain("run r1");
    const bad = runDoctorCommand(["--bogus"], { db, projectRoot: process.cwd() });
    expect(bad.exitCode).toBe(2);
  });
});
