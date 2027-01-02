import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { readRun, type LogEvent } from "../../src/core/event-log.ts";
import type { SqlDb } from "../../src/core/sqlite.ts";

export function readLines(path: string): string[] {
  try {
    return readFileSync(path, "utf8").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

export async function waitForLines(path: string, count: number, timeoutMs = 6_000): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const lines = readLines(path);
    if (lines.length >= count) return lines;
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${count} line(s) in ${basename(path)} (saw ${lines.length})`);
    }
    await Bun.sleep(10);
  }
}

export async function waitForFile(path: string, timeoutMs = 6_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8").trim();
      if (text.length > 0) return text;
    }
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${basename(path)}`);
    await Bun.sleep(10);
  }
}

export function readPids(file: string): number[] {
  const out: number[] = [];
  for (const line of readLines(file)) {
    const value = Number(line.split(/\s+/)[0]);
    if (Number.isInteger(value) && value > 0 && !out.includes(value)) out.push(value);
  }
  return out;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function waitAllDead(pids: readonly number[], timeoutMs = 5_000): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const left = pids.filter((pid) => isAlive(pid));
    if (left.length === 0) return [];
    if (Date.now() >= deadline) return left;
    await Bun.sleep(15);
  }
}

export function killPids(pids: readonly number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

export async function yieldEvents(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export interface LoggedCall {
  id: unknown;
  callId: string;
  method: string;
}

export function readRequestLog(logFile: string): LoggedCall[] {
  const out: LoggedCall[] = [];
  for (const line of readLines(logFile)) {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const params = (msg["params"] ?? {}) as Record<string, unknown>;
    const args = (params["arguments"] ?? {}) as Record<string, unknown>;
    const callId = typeof args["callId"] === "string" ? args["callId"] : "";
    out.push({ id: msg["id"], callId, method: typeof msg["method"] === "string" ? msg["method"] : "" });
  }
  return out;
}

export function countStrings(values: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

export function callIdsOf(logFile: string): string[] {
  return readRequestLog(logFile).filter((m) => m.method === "tools/call").map((m) => m.callId);
}

export function effectIdsOf(effectFile: string): string[] {
  return readLines(effectFile);
}

export interface Outcome {
  results: LogEvent[];
  unconfirmed: LogEvent[];
  payloads: Array<{ result?: Record<string, unknown>; unconfirmed?: Record<string, unknown> }>;
}

export function outcomesForTool(db: SqlDb, runId: string, tool: string): Outcome {
  const events = readRun(db, runId);
  const results: LogEvent[] = [];
  const unconfirmed: LogEvent[] = [];
  const payloads: Outcome["payloads"] = [];
  for (const event of events) {
    if (event.kind !== "tool.result" && event.kind !== "unconfirmed_effect") continue;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(event.payload) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (payload["tool"] !== tool) continue;
    if (event.kind === "tool.result") {
      results.push(event);
      payloads.push({ result: payload });
    } else {
      unconfirmed.push(event);
      payloads.push({ unconfirmed: payload });
    }
  }
  return { results, unconfirmed, payloads };
}

export function latestTurnRunId(db: SqlDb, sessionId: string): string {
  const row = db
    .query("SELECT turn_run_id AS runId FROM proj_session_runs WHERE run_id = ? ORDER BY turn DESC LIMIT 1")
    .get(sessionId) as { runId: string } | null;
  if (!row) throw new Error("no turn run found for session");
  return row.runId;
}
