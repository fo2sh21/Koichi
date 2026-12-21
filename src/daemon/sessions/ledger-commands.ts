import { renderLedger } from "../../context/ledger/ledger.ts";
import { addLedgerEntry, latestTurnRun, readLedger, retireLedgerEntry } from "../../context/ledger/store.ts";
import { scrubSecrets } from "../../core/event-log.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import { jsonRpcError } from "./errors.ts";

export const LEDGER_COMMANDS = [
  { name: "/rule", description: "Pin a rule for this session, word for word: /rule <text>", source: "builtin" as const },
  { name: "/decide", description: "Pin a decision for this session, word for word: /decide <text>", source: "builtin" as const },
  { name: "/rules", description: "List pinned rules and decisions", source: "builtin" as const },
  { name: "/retire", description: "Retire a pinned rule or decision: /retire <id>", source: "builtin" as const },
];

const LEDGER_NAMES: ReadonlySet<string> = new Set(["rule", "decide", "rules", "retire"]);

export function isLedgerCommand(name: string): boolean {
  return LEDGER_NAMES.has(name);
}

function nextSeq(db: Database, runId: string): number {
  const row = db.query("SELECT MAX(seq) AS m FROM events WHERE run_id = ?").get(runId) as { m: number | null };
  return (row.m ?? -1) + 1;
}

export function runLedgerCommand(db: Database, sessionId: string, name: string, args: string): string {
  const scope = { sessionId, runId: latestTurnRun(db, sessionId) };
  if (name === "rules") {
    const text = renderLedger(readLedger(db, scope).active);
    return text === "" ? "No pinned rules or decisions." : text;
  }
  if (name === "retire") {
    if (args === "") throw jsonRpcError(ERROR_CODES.invalid_params, "/retire needs an id: /retire <id>");
    const cur = readLedger(db, scope).active.find((e) => e.id === args);
    if (cur?.source === "instruction_file" && !cur.confirmed) {
      throw jsonRpcError(ERROR_CODES.invalid_params, `${args} comes from ${cur.path ?? "a project file"}; edit that file to remove it`);
    }
    const gone = retireLedgerEntry(db, sessionId, scope, args, "user");
    if (!gone) throw jsonRpcError(ERROR_CODES.invalid_params, `no pinned entry ${args}; /rules lists them`);
    return `Retired ${gone.id}.`;
  }
  const kind = name === "rule" ? "rule" : "decision";
  const text = String(scrubSecrets(args) ?? "").trim();
  if (text === "") throw jsonRpcError(ERROR_CODES.invalid_params, `/${name} needs text: /${name} <text>`);
  const { entry, added } = addLedgerEntry(db, sessionId, scope, { kind, text, source: "slash", seq: nextSeq(db, sessionId) });
  return added ? `Pinned ${entry.id}. It is sent with the next turn.` : `Already pinned as ${entry.id}.`;
}
