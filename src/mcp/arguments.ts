import { jsonSchemaInput, type JsonSchemaInput } from "../tools/json-schema-input.ts";
import type { ToolInputIssue } from "../tools/input-schema.ts";
import { cleanMcpModelSchema, cleanServerText } from "./server-tool.ts";
import type { McpToolDefinition } from "./types.ts";

export const MAX_ERROR_SCHEMA_CHARS = 8000;
const MAX_PROBLEMS = 5;
const MAX_ROUNDS = 200;
const NUMBER_TEXT = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const CUT_MARK = "\n…(input schema cut at 8,000 characters)";

export type PreparedArguments =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; message: string };

type Validation = ReturnType<JsonSchemaInput["safeParse"]>;
type Read = { ok: true; value: unknown } | { ok: false };
type Issue = { path: readonly PropertyKey[]; expected: string[] };

const pathKey = (path: readonly PropertyKey[]): string => JSON.stringify(path.map((part) => (typeof part === "symbol" ? part.toString() : part)));
const expectedTypes = (issue: ToolInputIssue): readonly string[] => (Array.isArray(issue.expected) ? issue.expected : []);

function ownChild(node: unknown, key: PropertyKey): Read {
  if (String(key) === "__proto__" || node === null || typeof node !== "object" || !Object.hasOwn(node, key)) return { ok: false };
  return { ok: true, value: (node as Record<PropertyKey, unknown>)[key] };
}

function readOwn(root: unknown, path: readonly PropertyKey[]): Read {
  let node = root;
  for (const key of path) {
    const next = ownChild(node, key);
    if (!next.ok) return next;
    node = next.value;
  }
  return { ok: true, value: node };
}

function writeOwn(root: unknown, path: readonly PropertyKey[], value: unknown): Read {
  if (path.length === 0) return { ok: true, value };
  let node = root;
  for (const key of path.slice(0, -1)) {
    const next = ownChild(node, key);
    if (!next.ok) return next;
    node = next.value;
  }
  const last = path[path.length - 1]!;
  if (!ownChild(node, last).ok) return { ok: false };
  Object.defineProperty(node as object, last, { value, writable: true, enumerable: true, configurable: true });
  return { ok: true, value: root };
}

interface DecimalParts {
  negative: boolean;
  digits: string;
  exponent: number;
}

/** Exact decimal digits and power of ten, with leading and trailing zeros dropped. */
function decimalParts(text: string): DecimalParts | null {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) return null;
  const fraction = match[3] ?? "";
  const exponent = match[4] === undefined ? 0 : Number(match[4]);
  if (!Number.isSafeInteger(exponent)) return null;
  let digits = (match[2]! + fraction).replace(/^0+/, "");
  if (digits.length === 0) return { negative: false, digits: "0", exponent: 0 };
  let trailing = 0;
  while (digits.endsWith("0")) {
    digits = digits.slice(0, -1);
    trailing++;
  }
  return { negative: match[1] === "-", digits, exponent: exponent - fraction.length + trailing };
}

function sameNumber(text: string, number: number): boolean {
  if (!Number.isFinite(number)) return false;
  const before = decimalParts(text);
  if (!before) return false;
  if ((before.digits === "0") !== (number === 0)) return false;
  const after = decimalParts(String(number));
  return after !== null && before.negative === after.negative && before.digits === after.digits && before.exponent === after.exponent;
}

function emptyForList(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === "string" && value.trim() === "");
}

function replacements(value: unknown, expected: readonly string[]): unknown[] {
  const out: unknown[] = [];
  const wants = (type: string): boolean => expected.includes(type);
  if (typeof value === "string") {
    const text = value.trim();
    if ((wants("number") || wants("integer")) && NUMBER_TEXT.test(text)) {
      const number = Number(text);
      const integerOnly = wants("integer") && !wants("number");
      if (Number.isFinite(number) && (!integerOnly || Number.isSafeInteger(number)) && sameNumber(text, number)) {
        out.push(number === 0 ? 0 : number);
      }
    }
    if (wants("boolean") && (value === "true" || value === "false")) out.push(value === "true");
    if (wants("object") || wants("array")) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (wants("object") && parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) out.push(parsed);
        else if (wants("array") && Array.isArray(parsed)) out.push(parsed);
      } catch {
        // Not JSON text, so only the list wrapper below may apply.
      }
    }
  }
  if (wants("array") && !Array.isArray(value) && !emptyForList(value)) out.push([value]);
  return out;
}

function hasTypeIssueAt(result: Validation, path: readonly PropertyKey[]): boolean {
  if (result.success) return false;
  const key = pathKey(path);
  return result.error.issues.some((issue) => expectedTypes(issue).length > 0 && pathKey(issue.path) === key);
}

function clipWithMark(text: string, maxChars: number, mark: string): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return chars.slice(0, Math.max(0, maxChars - Array.from(mark).length)).join("") + mark;
}

function invalidMessage(def: Pick<McpToolDefinition, "name" | "inputSchema">, issues: readonly ToolInputIssue[]): string {
  const lines = ["The arguments are not valid for this tool."];
  for (const issue of issues.slice(0, MAX_PROBLEMS)) {
    const path = cleanServerText(issue.path.map(String).join("."), { oneLine: true }) || "arguments";
    const message = cleanServerText(issue.message, { oneLine: true });
    lines.push(`- ${path}: ${message}`);
  }
  if (issues.length > MAX_PROBLEMS) lines.push(`- (${issues.length - MAX_PROBLEMS} more problems)`);
  let schema = "{}";
  try {
    schema = JSON.stringify(cleanMcpModelSchema(def.inputSchema), null, 2) ?? "{}";
  } catch {
    // Keep the placeholder for an unprintable schema.
  }
  return [...lines, "Input schema:", clipWithMark(schema, MAX_ERROR_SCHEMA_CHARS, CUT_MARK)].join("\n");
}

export function prepareArguments(def: Pick<McpToolDefinition, "name" | "inputSchema">, args: unknown): PreparedArguments {
  let validator: JsonSchemaInput;
  try {
    validator = jsonSchemaInput(def?.inputSchema);
  } catch (error) {
    const reason = error instanceof Error && error.message.length > 0 ? error.message : "the schema could not be read";
    return { ok: false, message: `The tool's input schema cannot be used: ${reason}.` };
  }
  const validate = (value: unknown): Validation => {
    try {
      return validator.safeParse(value);
    } catch {
      return { success: false, error: { issues: [{ path: [], message: "the arguments could not be checked against the schema" }] } };
    }
  };
  const first = validate(args);
  if (first.success) return { ok: true, args: args as Record<string, unknown> };
  const firstIssues = first.error.issues;
  let current: unknown;
  try {
    current = structuredClone(args);
  } catch {
    return { ok: false, message: invalidMessage(def, firstIssues) };
  }
  const touched = new Set<string>();
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const result = validate(current);
    if (result.success) return { ok: true, args: current as Record<string, unknown> };
    const groups = new Map<string, Issue>();
    for (const issue of result.error.issues) {
      const expected = expectedTypes(issue);
      if (expected.length === 0) continue;
      const key = pathKey(issue.path);
      if (touched.has(key)) continue;
      let group = groups.get(key);
      if (!group) groups.set(key, (group = { path: issue.path, expected: [] }));
      for (const type of expected) if (!group.expected.includes(type)) group.expected.push(type);
    }
    let changed = false;
    for (const group of groups.values()) {
      touched.add(pathKey(group.path));
      const found = readOwn(current, group.path);
      if (!found.ok) continue;
      for (const replacement of replacements(found.value, group.expected)) {
        let cloned: unknown;
        try {
          cloned = structuredClone(current);
        } catch {
          break;
        }
        if (!writeOwn(cloned, group.path, replacement).ok) break;
        const check = validate(cloned);
        if (check.success) return { ok: true, args: cloned as Record<string, unknown> };
        if (!hasTypeIssueAt(check, group.path)) {
          current = cloned;
          changed = true;
          break;
        }
      }
      if (changed) break;
    }
    if (!changed) break;
  }
  return { ok: false, message: invalidMessage(def, firstIssues) };
}
