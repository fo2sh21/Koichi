import type { SqlDb as Database } from "./sqlite.ts";
import { getRollbackIntervals, isSeqRolledBack, type LogEvent } from "./event-log.ts";
import { isGitPush, isPackageInstall } from "./irreversible-commands.ts";

export type IrreversibleFlagKind =
  | "network_call"
  | "external_service"
  | "opaque"
  | "persistent_effect"
  | "process_running"
  | "package_install"
  | "git_push"
  | "irreversible";

export interface IrreversibleFlag {
  kind: IrreversibleFlagKind;
  tool: string;
  seq: number;
  runId: string;
  detail?: string;
}

export const HONESTY_SENTENCE =
  "Restores files and conversation, never external effects such as network calls, installs or pushes.";

const CLASS_FLAGS = new Set<string>(["network_call", "external_service", "opaque", "persistent_effect"]);

function parse(payload: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(payload) as unknown;
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function argsOf(byId: Map<number, LogEvent>, p: Record<string, unknown>): Record<string, unknown> {
  const prop = typeof p.proposalId === "number" ? byId.get(p.proposalId) : undefined;
  const pp = prop ? parse(prop.payload) : null;
  const args = pp?.args;
  return typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
}

export function collectIrreversibleFlags(db: Database, runId: string, afterSeq: number, uptoSeq = Infinity): IrreversibleFlag[] {
  const events = db
    .query(
      "SELECT id, seq, kind, actor, payload FROM events WHERE run_id = ? AND kind IN ('tool.proposed', 'tool.result', 'rollback.completed') ORDER BY seq ASC",
    )
    .all(runId) as LogEvent[];
  const intervals = getRollbackIntervals(events);
  const byId = new Map(events.filter((e) => e.kind === "tool.proposed").map((e) => [e.id, e] as const));
  const flags: IrreversibleFlag[] = [];
  const started = new Map<string, IrreversibleFlag>();
  const stopped = new Set<string>();
  for (const e of events) {
    if (e.kind !== "tool.result" || isSeqRolledBack(e.seq, intervals)) continue;
    const p = parse(e.payload);
    if (!p || p.ok !== true) continue;
    const tool = typeof p.tool === "string" ? p.tool : "unknown";
    const args = tool === "run_cmd" ? argsOf(byId, p) : {};
    if (typeof args.stopHandle === "string") stopped.add(args.stopHandle);
    if (e.seq <= afterSeq || e.seq > uptoSeq) continue;
    const kinds = new Set<IrreversibleFlagKind>();
    let detail: string | undefined;
    if (typeof p.effectClass === "string" && CLASS_FLAGS.has(p.effectClass)) kinds.add(p.effectClass as IrreversibleFlagKind);
    if (p.reversibility === "irreversible") kinds.add("irreversible");
    if (tool === "run_cmd") {
      const out = typeof p.output === "object" && p.output !== null ? (p.output as Record<string, unknown>) : {};
      const command = typeof args.command === "string" ? args.command : typeof out.command === "string" ? out.command : "";
      if (command && isPackageInstall(command)) {
        kinds.add("package_install");
        detail = command.slice(0, 120);
      }
      if (command && isGitPush(command)) kinds.add("git_push");
      if ((args.background === "run" || args.background === "detached") && typeof out.handle === "string") {
        const f: IrreversibleFlag = { kind: "process_running", tool, seq: e.seq, runId, detail: command.slice(0, 120) };
        started.set(out.handle, f);
      }
    }
    for (const kind of kinds) flags.push({ kind, tool, seq: e.seq, runId, ...(detail && kind === "package_install" ? { detail } : {}) });
  }
  for (const [handle, f] of started) if (!stopped.has(handle)) flags.push(f);
  return flags.sort((a, b) => a.seq - b.seq);
}

export function formatFlags(flags: readonly IrreversibleFlag[]): string[] {
  const byKind = new Map<IrreversibleFlagKind, { count: number; tools: Set<string> }>();
  for (const f of flags) {
    const cur = byKind.get(f.kind) ?? { count: 0, tools: new Set<string>() };
    cur.count++;
    cur.tools.add(f.tool);
    byKind.set(f.kind, cur);
  }
  return [...byKind].map(([kind, v]) => `${kind} ×${v.count} (${[...v.tools].join(", ")})`);
}

export function checkpointFlagsJson(db: Database, runId: string, label: string): string | null {
  if (label.startsWith("PRE_RESTORE_") || label === "EXTERNAL_USER_EDIT") return null;
  const prev = db
    .query("SELECT MAX(e.seq) AS seq FROM checkpoints c JOIN events e ON e.id = c.event_id WHERE c.run_id = ?")
    .get(runId) as { seq: number | null } | null;
  const flags = collectIrreversibleFlags(db, runId, prev?.seq ?? -1);
  return flags.length > 0 ? JSON.stringify(flags) : null;
}
