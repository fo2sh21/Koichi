import type { SqlDb as Database } from "../../core/sqlite.ts";
import { parseCommand } from "./parse.ts";
import { exeBaseOf } from "./table.ts";
import { parseVercelArgs } from "./vercel.ts";

function normalizeAppName(name: string): string {
  const lower = name.trim().toLowerCase();
  return lower.endsWith(".exe") ? lower.slice(0, -".exe".length) : lower;
}

function appNameOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const rec = value as Record<string, unknown>;
  if (rec.ok !== true) return undefined;
  const data = rec.data;
  if (typeof data !== "object" || data === null) return undefined;
  const app = (data as Record<string, unknown>).app;
  return typeof app === "string" && app.length > 0 ? app : undefined;
}

function launchedAppName(output: unknown): string | undefined {
  if (typeof output === "string") {
    try {
      return appNameOf(JSON.parse(output));
    } catch {
      return undefined;
    }
  }
  if (typeof output === "object" && output !== null) {
    const rec = output as Record<string, unknown>;
    if (typeof rec.output === "string") {
      try {
        const app = appNameOf(JSON.parse(rec.output));
        if (app !== undefined) return app;
      } catch {
        return undefined;
      }
    }
    return appNameOf(output);
  }
  return undefined;
}

function isDesktopLaunch(command: string): boolean {
  const parsed = parseCommand(command);
  if (!parsed.ok) return false;
  return parsed.chain.stages.some(
    (stage) =>
      exeBaseOf(stage.argv[0] ?? "") === "agent-desktop" &&
      parseVercelArgs("agent-desktop", stage.argv.slice(1)).sub === "launch",
  );
}

function launchedApps(db: Database, runId: string): Set<string> {
  const apps = new Set<string>();
  const proposed = db
    .query("SELECT id, payload FROM events WHERE run_id = ? AND kind = 'tool.proposed'")
    .all(runId) as { id: number; payload: string }[];
  const commands = new Map<number, string>();
  for (const row of proposed) {
    try {
      const p = JSON.parse(row.payload) as { tool?: unknown; args?: { command?: unknown } };
      if (p.tool === "run_cmd" && typeof p.args?.command === "string") commands.set(row.id, p.args.command);
    } catch {
      continue;
    }
  }
  if (commands.size === 0) return apps;
  const results = db
    .query("SELECT payload FROM events WHERE run_id = ? AND kind = 'tool.result'")
    .all(runId) as { payload: string }[];
  for (const row of results) {
    let r: { tool?: unknown; ok?: unknown; proposalId?: unknown; output?: unknown };
    try {
      r = JSON.parse(row.payload) as typeof r;
    } catch {
      continue;
    }
    if (r.tool !== "run_cmd" || r.ok !== true || typeof r.proposalId !== "number") continue;
    const command = commands.get(r.proposalId);
    if (command === undefined || !isDesktopLaunch(command)) continue;
    const app = launchedAppName(r.output);
    if (app !== undefined) apps.add(normalizeAppName(app));
  }
  return apps;
}

export function closeAppNeedsAsk(args: unknown, db: Database | undefined, runId: string | undefined): boolean {
  const rec = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
  if (typeof rec.command !== "string") return false;
  const parsed = parseCommand(rec.command);
  if (!parsed.ok) return false;
  const targets: (string | undefined)[] = [];
  for (const stage of parsed.chain.stages) {
    if (exeBaseOf(stage.argv[0] ?? "") !== "agent-desktop") continue;
    const p = parseVercelArgs("agent-desktop", stage.argv.slice(1));
    if (p.sub !== "close-app") continue;
    targets.push(p.afterSub.find((a) => !a.startsWith("-")));
  }
  if (targets.length === 0) return false;
  if (!db || !runId) return true;
  let launched: Set<string>;
  try {
    launched = launchedApps(db, runId);
  } catch {
    return true;
  }
  return targets.some((t) => t === undefined || !launched.has(normalizeAppName(t)));
}
