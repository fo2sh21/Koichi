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

const MAX_SCAN_DEPTH = 64;
const MAX_ARG_KEYS = 2_000;
const MAX_ARG_NODES = 20_000;
const MAX_SCHEMA_KEYS = 2_000;
const MAX_SCHEMA_NODES = 20_000;
const MAX_FIELD_NAME_CHARS = 80;
const CUT_MARK = "…(cut)";
const TRUNCATED_LINE = "Warning: the fields could not all be checked; look at the arguments yourself.";

interface ScanState {
  keys: number;
  nodes: number;
  truncated: boolean;
  refs: Set<string>;
}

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectArgKeys(value: unknown, out: string[], depth: number, state: ScanState): void {
  if (state.truncated || value === null || typeof value !== "object") return;
  if (depth > MAX_SCAN_DEPTH || ++state.nodes > MAX_ARG_NODES) {
    state.truncated = true;
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (state.truncated) return;
      collectArgKeys(item, out, depth + 1, state);
    }
    return;
  }
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (state.keys >= MAX_ARG_KEYS) {
      state.truncated = true;
      return;
    }
    state.keys++;
    out.push(key);
    collectArgKeys(val, out, depth + 1, state);
    if (state.truncated) return;
  }
}

const CHILD_SCHEMA_KEYS = ["anyOf", "oneOf", "allOf", "prefixItems"] as const;
const SINGLE_SCHEMA_KEYS = [
  "additionalProperties",
  "unevaluatedProperties",
  "additionalItems",
  "unevaluatedItems",
  "propertyNames",
  "if",
  "then",
  "else",
  "not",
  "contains",
  "contentSchema",
] as const;
const SCHEMA_MAP_KEYS = ["patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"] as const;

function resolveLocalRef(root: Record<string, unknown>, ref: string): Record<string, unknown> | undefined {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let node: unknown = root;
  for (const rawPart of ref.slice(2).split("/")) {
    let part: string;
    try {
      part = decodeURIComponent(rawPart).replace(/~1/g, "/").replace(/~0/g, "~");
    } catch {
      return undefined;
    }
    if (!isRecord(node) || part === "__proto__" || part === "constructor" || part === "prototype" || !Object.hasOwn(node, part)) return undefined;
    node = node[part];
  }
  return isRecord(node) ? node : undefined;
}

function collectSchemaKeys(schema: unknown, root: Record<string, unknown>, out: string[], depth: number, state: ScanState): void {
  if (state.truncated || !isRecord(schema)) return;
  if (depth > MAX_SCAN_DEPTH || ++state.nodes > MAX_SCHEMA_NODES) {
    state.truncated = true;
    return;
  }
  const ref = schema.$ref;
  if (typeof ref === "string" && !state.refs.has(ref)) {
    state.refs.add(ref);
    collectSchemaKeys(resolveLocalRef(root, ref), root, out, depth + 1, state);
  }
  const props = schema.properties;
  if (isRecord(props)) {
    for (const [key, val] of Object.entries(props)) {
      if (state.keys >= MAX_SCHEMA_KEYS) {
        state.truncated = true;
        return;
      }
      state.keys++;
      out.push(key);
      collectSchemaKeys(val, root, out, depth + 1, state);
      if (state.truncated) return;
    }
  }
  for (const keyword of SCHEMA_MAP_KEYS) {
    const map = schema[keyword];
    if (!isRecord(map)) continue;
    for (const val of Object.values(map)) {
      collectSchemaKeys(val, root, out, depth + 1, state);
      if (state.truncated) return;
    }
  }
  for (const keyword of SINGLE_SCHEMA_KEYS) {
    const child = schema[keyword];
    if (isRecord(child)) {
      collectSchemaKeys(child, root, out, depth + 1, state);
      if (state.truncated) return;
    }
  }
  for (const keyword of CHILD_SCHEMA_KEYS) {
    const list = schema[keyword];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (isRecord(item)) {
        collectSchemaKeys(item, root, out, depth + 1, state);
        if (state.truncated) return;
      }
    }
  }
  const items = schema.items;
  if (Array.isArray(items)) {
    for (const item of items) {
      if (isRecord(item)) {
        collectSchemaKeys(item, root, out, depth + 1, state);
        if (state.truncated) return;
      }
    }
  } else if (isRecord(items)) {
    collectSchemaKeys(items, root, out, depth + 1, state);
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
  const argState: ScanState = { keys: 0, nodes: 0, truncated: false, refs: new Set() };
  const schemaState: ScanState = { keys: 0, nodes: 0, truncated: false, refs: new Set() };
  collectArgKeys(args, fieldNames, 0, argState);
  const schemaRoot = isRecord(schema) ? schema : undefined;
  if (schemaRoot) collectSchemaKeys(schemaRoot, schemaRoot, fieldNames, 0, schemaState);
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
  if (argState.truncated || schemaState.truncated) lines.push(TRUNCATED_LINE);
  return lines;
}
