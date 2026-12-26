const WRITE_VERBS = new Set([
  "write",
  "delete",
  "del",
  "remove",
  "rm",
  "drop",
  "update",
  "edit",
  "patch",
  "put",
  "post",
  "send",
  "email",
  "mail",
  "publish",
  "deploy",
  "exec",
  "execute",
  "run",
  "eval",
  "spawn",
  "kill",
  "create",
  "add",
  "insert",
  "append",
  "overwrite",
  "replace",
  "truncate",
  "destroy",
  "purge",
  "wipe",
  "reset",
  "grant",
  "revoke",
  "approve",
  "merge",
  "push",
  "commit",
  "close",
  "archive",
  "move",
  "rename",
  "copy",
  "upload",
  "install",
  "uninstall",
  "modify",
  "mutate",
  "change",
  "set",
  "enable",
  "disable",
  "start",
  "stop",
  "restart",
  "pay",
  "charge",
  "transfer",
  "refund",
  "reply",
  "invite",
  "share",
  "trigger",
  "invoke",
]);

const SENSITIVE_FIELDS = new Set([
  "command",
  "cmd",
  "cmds",
  "script",
  "scripts",
  "sql",
  "query",
  "queries",
  "url",
  "urls",
  "path",
  "paths",
  "uri",
  "filepath",
  "shell",
]);

import { escapeUntrustedMarkers } from "../../context/markers.ts";
import { sanitizeText } from "../../core/text-sanitize.ts";
import { scrubText } from "./input.ts";

const MAX_SCAN_DEPTH = 6;
const MAX_SCAN_KEYS = 200;
const MAX_FIELD_NAME_CHARS = 80;
const CUT_MARK = "…(cut)";

function printableFieldName(raw: string): string {
  const flat = scrubText(sanitizeText(raw)).replace(/\s+/g, " ").trim();
  const escaped = escapeUntrustedMarkers(flat);
  const chars = Array.from(escaped);
  return chars.length > MAX_FIELD_NAME_CHARS ? `${chars.slice(0, MAX_FIELD_NAME_CHARS).join("")}${CUT_MARK}` : escaped;
}

function nameTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

function collectArgKeys(value: unknown, out: string[], depth: number, state: { seen: number }): void {
  if (depth > MAX_SCAN_DEPTH || state.seen >= MAX_SCAN_KEYS || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (state.seen >= MAX_SCAN_KEYS) break;
      collectArgKeys(item, out, depth + 1, state);
    }
    return;
  }
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (state.seen >= MAX_SCAN_KEYS) break;
    state.seen++;
    out.push(key);
    collectArgKeys(val, out, depth + 1, state);
  }
}

function collectSchemaKeys(schema: Record<string, unknown> | undefined, out: string[], depth: number, state: { seen: number }): void {
  if (!schema || depth > MAX_SCAN_DEPTH || state.seen >= MAX_SCAN_KEYS) return;
  const props = schema.properties;
  if (typeof props === "object" && props !== null && !Array.isArray(props)) {
    for (const [key, val] of Object.entries(props as Record<string, unknown>)) {
      if (state.seen >= MAX_SCAN_KEYS) break;
      state.seen++;
      out.push(key);
      if (typeof val === "object" && val !== null && !Array.isArray(val)) {
        collectSchemaKeys(val as Record<string, unknown>, out, depth + 1, state);
      }
    }
  }
}

/**
 * Warnings derived strictly from tool name, argument field names, and schema field names.
 * Server-supplied hints are never accepted here, so hints can never suppress a warning.
 */
export function mcpWarnings(toolName: string, args: unknown, schema?: Record<string, unknown>): string[] {
  const localName = toolName.includes("__") ? toolName.slice(toolName.indexOf("__") + 2) : toolName;
  const matchedVerbs = [...new Set(nameTokens(localName).filter((t) => WRITE_VERBS.has(t)))];
  const fieldNames: string[] = [];
  const state = { seen: 0 };
  collectArgKeys(args, fieldNames, 0, state);
  collectSchemaKeys(schema, fieldNames, 0, state);
  const matchedFields = [
    ...new Set(
      fieldNames
        .filter((key) => nameTokens(key).some((tok) => SENSITIVE_FIELDS.has(tok)))
        .map(printableFieldName)
        .filter((name) => name.length > 0),
    ),
  ].slice(0, 12);

  const lines: string[] = [];
  if (matchedVerbs.length > 0) {
    lines.push(`Warning: tool name suggests a write or action (${matchedVerbs.join(", ")}).`);
  }
  if (matchedFields.length > 0) {
    lines.push(`Warning: fields include sensitive names (${matchedFields.join(", ")}).`);
  }
  return lines;
}
