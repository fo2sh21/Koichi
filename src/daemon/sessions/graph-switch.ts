import { type CodeGraphConfig, type CodeModeConfig, effectiveCodeGraph } from "../../config/code-graph-config.ts";
import { appendEvent } from "../../core/event-log.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import type { ToolCatalog } from "../../tools/catalog.ts";
import { catalogExecOpts } from "../../tools/code-graph-registry.ts";

interface GraphOperatorConfig {
  codeGraph?: CodeGraphConfig;
  codeMode?: CodeModeConfig;
}

/** What /graph on or /graph off last set for this session; undefined means the operator config decides. */
export function readGraphSwitch(db: Database, sessionId: string): boolean | undefined {
  const row = db
    .query("SELECT payload FROM events WHERE run_id = ? AND kind = 'session.graph_changed' ORDER BY id DESC LIMIT 1")
    .get(sessionId) as { payload: string } | null;
  if (!row) return undefined;
  try {
    const on = (JSON.parse(row.payload) as { on?: unknown }).on;
    return typeof on === "boolean" ? on : undefined;
  } catch {
    return undefined;
  }
}

export function setGraphSwitch(db: Database, sessionId: string, on: boolean): void {
  appendEvent(db, sessionId, "session.graph_changed", { on }, { actor: "kernel" });
}

export function carryGraphSwitch(db: Database, fromSessionId: string, toSessionId: string): void {
  const on = readGraphSwitch(db, fromSessionId);
  if (on !== undefined) setGraphSwitch(db, toSessionId, on);
}

export function toolOptsFor(catalog: ToolCatalog, op: GraphOperatorConfig, on: boolean | undefined): ReturnType<typeof catalogExecOpts> {
  const graph = on === undefined ? op.codeGraph : on ? { ...op.codeGraph, tools: true, navTools: true } : { ...op.codeGraph, navTools: false };
  return catalogExecOpts(catalog, effectiveCodeGraph(graph, op.codeMode));
}

/** Every reader of a session's toolset must go through here, or approvals get checked against the wrong tools. */
export function sessionToolOpts(deps: { db: Database; catalog: ToolCatalog }, sessionId: string, op: GraphOperatorConfig): ReturnType<typeof catalogExecOpts> {
  return toolOptsFor(deps.catalog, op, readGraphSwitch(deps.db, sessionId));
}
