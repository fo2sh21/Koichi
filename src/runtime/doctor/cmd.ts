import type { SqlDb as Database } from "../../core/sqlite.ts";
import { DoctorUsageError, readEventsByRun, readRunStatuses, readSessionMeta, resolveTarget } from "./load.ts";
import { runDoctorChecks } from "./checks.ts";
import { formatJson, formatText, type DoctorReport } from "./format.ts";

export const DOCTOR_USAGE = "usage: cli.ts doctor [<sessionId|runId>|env] [--json] [--probe] [--state-dir dir] [--project-root dir]";

export interface DoctorCmdOptions {
  db: Database;
  projectRoot: string;
}

export function runDoctorOnDb(db: Database, projectRoot: string, id: string | undefined, json: boolean): { exitCode: number; output: unknown } {
  let target: { sessionId: string | null; runIds: string[] };
  try {
    target = resolveTarget(db, id, projectRoot);
  } catch (e) {
    if (e instanceof DoctorUsageError) return { exitCode: 2, output: e.message };
    throw e;
  }
  const eventsByRun = readEventsByRun(db, target.runIds);
  const runStatuses = readRunStatuses(db, target.runIds);
  const sessionMeta = target.sessionId ? readSessionMeta(db, target.sessionId) : null;
  const { totals, findings } = runDoctorChecks({
    sessionId: target.sessionId,
    runIds: target.runIds,
    eventsByRun,
    runStatuses,
    sessionMeta,
  });
  const report: DoctorReport = { sessionId: target.sessionId, runIds: target.runIds, totals, findings, sessionMeta };
  if (json) return { exitCode: findings.some((f) => f.level === "error") ? 1 : 0, output: formatJson(report) };
  return { exitCode: findings.some((f) => f.level === "error") ? 1 : 0, output: formatText(report) };
}

const GLOBAL_FLAGS = new Set(["--state-dir", "--project-root", "--db", "--harness-root", "--allowed-roots", "--no-outside-reads"]);

export function isEnvDoctorCommand(rawArgs: string[]): boolean {
  let id: string | undefined;
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i]!;
    if (a === "--json" || a === "--probe") continue;
    if (GLOBAL_FLAGS.has(a.split("=")[0]!)) {
      if (!a.includes("=") && a !== "--no-outside-reads") i++;
      continue;
    }
    if (a.startsWith("--")) continue;
    if (id === undefined) id = a;
    else break;
  }
  return id === "env";
}

export function runDoctorCommand(rawArgs: string[], opts: DoctorCmdOptions): { exitCode: number; output: unknown } {
  let id: string | undefined;
  let json = false;
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i]!;
    if (a === "--json") json = true;
    else if (GLOBAL_FLAGS.has(a.split("=")[0]!)) {
      if (!a.includes("=") && a !== "--no-outside-reads") i++;
    } else if (a.startsWith("--")) {
      return { exitCode: 2, output: DOCTOR_USAGE };
    } else if (id === undefined) {
      id = a;
    } else {
      return { exitCode: 2, output: DOCTOR_USAGE };
    }
  }
  return runDoctorOnDb(opts.db, opts.projectRoot, id, json);
}
