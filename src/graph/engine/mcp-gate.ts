import { appendEvent } from "../../core/event-log.ts";
import { scrubStringWithFlag } from "../../core/scrub.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import type { Verdict } from "../../gateway/chain-types.ts";
import type { McpToolDefinition, McpToolState } from "../../mcp/types.ts";
import type { ToolDef } from "../../tools/contracts.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import { parseHeldApprovalId } from "./outside-open-ask.ts";
import type { RunContext } from "./run-context.ts";

const MAX_TEXT = 240;

function cleanText(raw: string, max = MAX_TEXT): string {
  const scrubbed = scrubStringWithFlag(raw).out.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim();
  return scrubbed.length <= max ? scrubbed : `${scrubbed.slice(0, max)}...`;
}

function schemaProps(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  const props = schema?.properties;
  return typeof props === "object" && props !== null && !Array.isArray(props) ? (props as Record<string, unknown>) : {};
}

function schemaRequired(schema: Record<string, unknown> | undefined): Set<string> {
  const req = schema?.required;
  return Array.isArray(req) ? new Set(req.filter((x): x is string => typeof x === "string")) : new Set();
}

export function describeMcpChange(state: McpToolState): string[] {
  const lines: string[] = [];
  if (state.status === "off") {
    lines.push("Status: turned off");
  } else {
    lines.push("Status: changed or new since it was approved");
  }
  if (state.reason) {
    lines.push(`Why: ${cleanText(state.reason)}`);
  }
  const prev = state.previous;
  if (!prev) {
    if (state.status === "unchecked") lines.push("What changed: new tool (not approved yet).");
    return lines;
  }
  const cur = state.definition;
  const changes = diffDefinitions(prev, cur);
  if (changes.length === 0) {
    lines.push("What changed: definition hash changed.");
  } else {
    lines.push(`What changed: ${changes.join("; ")}`);
  }
  return lines;
}

function diffDefinitions(prev: McpToolDefinition, cur: McpToolDefinition): string[] {
  const out: string[] = [];
  if (prev.description !== cur.description) {
    out.push("description changed");
  }
  const oldProps = schemaProps(prev.inputSchema);
  const newProps = schemaProps(cur.inputSchema);
  const oldKeys = Object.keys(oldProps);
  const newKeys = Object.keys(newProps);
  const added = newKeys.filter((k) => !Object.hasOwn(oldProps, k));
  const removed = oldKeys.filter((k) => !Object.hasOwn(newProps, k));
  const altered = newKeys.filter(
    (k) => Object.hasOwn(oldProps, k) && JSON.stringify(oldProps[k]) !== JSON.stringify(newProps[k]),
  );
  if (added.length > 0) out.push(`added fields: ${added.map((k) => cleanText(k, 60)).join(", ")}`);
  if (removed.length > 0) out.push(`removed fields: ${removed.map((k) => cleanText(k, 60)).join(", ")}`);
  if (altered.length > 0) out.push(`changed fields: ${altered.map((k) => cleanText(k, 60)).join(", ")}`);
  const oldReq = schemaRequired(prev.inputSchema);
  const newReq = schemaRequired(cur.inputSchema);
  const reqAdded = [...newReq].filter((k) => !oldReq.has(k));
  const reqRemoved = [...oldReq].filter((k) => !newReq.has(k));
  if (reqAdded.length > 0) out.push(`now required: ${reqAdded.map((k) => cleanText(k, 60)).join(", ")}`);
  if (reqRemoved.length > 0) out.push(`no longer required: ${reqRemoved.map((k) => cleanText(k, 60)).join(", ")}`);
  if (JSON.stringify(prev.hints ?? {}) !== JSON.stringify(cur.hints ?? {})) {
    out.push("hints changed");
  }
  return out;
}

function alreadyWarnedChanged(db: Database, sessionId: string, runId: string, tool: string, defHash: string): boolean {
  try {
    const row = db
      .query(
        `SELECT 1 AS hit FROM events
         WHERE kind = 'loop.warn'
           AND json_extract(payload, '$.kind') = 'mcp_tool_changed'
           AND json_extract(payload, '$.tool') = ?1
           AND json_extract(payload, '$.defHash') = ?2
           AND (run_id = ?3 OR run_id = ?4 OR run_id IN (SELECT turn_run_id FROM proj_session_runs WHERE run_id = ?3))
         LIMIT 1`,
      )
      .get(tool, defHash, sessionId, runId) as { hit: number } | null;
    return row !== null;
  } catch {
    return false;
  }
}

export function shownMcpDefHash(
  db: Database,
  runId: string,
  tool: string,
  approvalId?: string,
): string | undefined {
  const heldId = parseHeldApprovalId(approvalId);
  if (heldId !== undefined) {
    try {
      const row = db
        .query(
          "SELECT json_extract(payload, '$.tool') AS tool, json_extract(payload, '$.mcpDefHash') AS defHash FROM events WHERE id = ? AND kind = 'action.held'",
        )
        .get(heldId) as { tool: string | null; defHash: string | null } | null;
      if (row && row.tool === tool && typeof row.defHash === "string" && row.defHash.length > 0) {
        return row.defHash;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
  try {
    const row = db
      .query(
        "SELECT json_extract(payload, '$.tool') AS tool, json_extract(payload, '$.mcpDefHash') AS defHash FROM events WHERE run_id = ? AND kind = 'run.paused' ORDER BY seq DESC LIMIT 1",
      )
      .get(runId) as { tool: string | null; defHash: string | null } | null;
    if (row && row.tool === tool && typeof row.defHash === "string" && row.defHash.length > 0) {
      return row.defHash;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export const MCP_CHANGED_AGAIN_MESSAGE = "The tool changed again after the card was shown; check it again.";

/**
 * Checks whether an ordinary MCP call's approval still matches the live tool defHash.
 * A missing or mismatched shown hash makes the old approval stale and asks again.
 */
export function checkStaleMcpApproval(
  rc: RunContext,
  toolName: string,
  def: ToolDef | undefined,
  verdict: Verdict,
  callApprovalId: string | undefined,
): ChangedToolOutcome | null {
  if (!def?.mcp || verdict.outsideItem || callApprovalId === undefined) return null;
  const liveDefHash = rc.opts.mcp?.toolState(toolName)?.state.defHash ?? def.mcp.defHash;
  const shownHash = shownMcpDefHash(rc.db, rc.runId, toolName, callApprovalId);
  if (shownHash === liveDefHash) return null;
  const extraLines = [MCP_CHANGED_AGAIN_MESSAGE, ...(verdict.outsideItemCard ?? [])];
  return {
    mcpDefHash: liveDefHash,
    verdict: {
      ...verdict,
      verdict: "ask",
      askScope: "always_ask_class",
      reversibility: "irreversible",
      permission: undefined,
      reason: MCP_CHANGED_AGAIN_MESSAGE,
      outsideItemCard: extraLines,
    },
  };
}

export interface ChangedToolOutcome {
  verdict: Verdict;
  mcpDefHash?: string;
}

/**
 * Enforces item 6 for any server tool whose state is not `on`.
 * Returns `null` when the tool is `on`, unknown, or was just accepted with a matching hash.
 * Never skipped by grants, allow rules, or `mcpAllowed`.
 */
export function checkChangedMcpTool(
  rc: RunContext,
  toolName: string,
  verdict: Verdict,
  callApprovalId: string | undefined,
): ChangedToolOutcome | null {
  const mcp = rc.opts.mcp;
  if (!mcp) return null;
  const info = mcp.toolState(toolName);
  if (!info || info.state.status === "on") return null;

  const { db, opts, runId } = rc;
  const sessionId = opts.sessionId ?? runId;
  const state = info.state;
  const changeLines = describeMcpChange(state);

  // Auto, unattended, and plan refuse with a notice once per (tool, defHash).
  if (opts.mode === "plan" || rc.desugared.tier === "auto" || opts.attended !== true) {
    const reason =
      state.status === "off"
        ? `${toolName} is turned off${state.reason ? `: ${cleanText(state.reason)}` : ""}`
        : `${toolName} changed since it was approved and cannot run in this mode`;
    if (!alreadyWarnedChanged(db, sessionId, runId, toolName, state.defHash)) {
      try {
        withLogWriteRetry("loop.warn.mcp_tool_changed", () =>
          appendEvent(
            db,
            runId,
            "loop.warn",
            {
              kind: "mcp_tool_changed",
              tool: toolName,
              server: info.server,
              defHash: state.defHash,
              status: state.status,
              message: reason,
            },
            { actor: "kernel" },
          ),
        );
      } catch {}
    }
    return {
      verdict: {
        verdict: "deny",
        reason,
      },
    };
  }

  // If the person just approved a card showing THIS exact defHash, accept it before running.
  if (callApprovalId !== undefined) {
    const shownHash = shownMcpDefHash(db, runId, toolName, callApprovalId);
    if (shownHash === state.defHash) {
      if (mcp.accept(toolName, state.defHash)) {
        return null;
      }
    }
  }

  const extra = callApprovalId !== undefined ? [MCP_CHANGED_AGAIN_MESSAGE] : [];
  const card = [...extra, `Server: ${info.server}`, `Tool: ${toolName}`, ...changeLines];
  const reason = [
    ...extra,
    state.status === "off" ? `${toolName} is turned off.` : `${toolName} changed since it was approved.`,
    ...changeLines.filter((l) => l.startsWith("Why:") || l.startsWith("What changed:")),
  ].join(" ");

  // No `permission.value === "review"`, so smart mode asks the person directly without the reviewer.
  return {
    mcpDefHash: state.defHash,
    verdict: {
      ...verdict,
      verdict: "ask",
      askScope: "always_ask_class",
      reversibility: "irreversible",
      permission: undefined,
      reason,
      outsideItemCard: card,
    },
  };
}
