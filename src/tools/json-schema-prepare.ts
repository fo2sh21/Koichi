import { RE2JS } from "re2js";

export type JsonObject = Record<string, unknown>;

const MAX_SCHEMA_BYTES = 256 * 1024;
const MAX_SCHEMA_DEPTH = 64;
const MAX_PATTERN = 1000;
const MAX_CHECK_COST = 100_000;

const ONE = new Set(["not", "if", "then", "else", "items", "additionalItems", "unevaluatedItems", "contains", "additionalProperties", "unevaluatedProperties", "propertyNames"]);
const LIST = new Set(["allOf", "anyOf", "oneOf", "prefixItems", "items"]);
const MAP = new Set(["properties", "patternProperties", "dependentSchemas", "$defs", "definitions", "dependencies"]);
const REFERENCES = new Set(["$ref", "$dynamicRef"]);
const DEFINITIONS = new Set(["$defs", "definitions"]);

export function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function compileLinearPattern(pattern: string): RE2JS {
  return RE2JS.compile(RE2JS.translateRegExp(pattern));
}

function patternRuns(pattern: string): boolean {
  if (pattern.length > MAX_PATTERN) return false;
  try {
    compileLinearPattern(pattern);
    return true;
  } catch {
    return false;
  }
}

export interface PreparedSchema {
  schema: JsonObject;
  /** Patterns the linear-time engine cannot run. They are left out of the check, never refused. */
  unchecked: string[];
}

/** Copies a stranger's schema into a form that is safe to compile, or throws with the reason it is not. */
export function prepareSchema(raw: JsonObject): PreparedSchema {
  assertDepth(raw, 0);
  if (JSON.stringify(raw).length > MAX_SCHEMA_BYTES) throw new Error("the schema is too large");
  const unchecked: string[] = [];
  const schema = walk(raw, unchecked) as JsonObject;
  assertAffordable(schema);
  return { schema, unchecked };
}

function assertDepth(v: unknown, depth: number): void {
  if (typeof v !== "object" || v === null) return;
  if (depth > MAX_SCHEMA_DEPTH) throw new Error("the schema is nested too deeply");
  for (const child of Object.values(v)) assertDepth(child, depth + 1);
}

function walk(node: unknown, unchecked: string[]): unknown {
  if (!isObject(node)) return node;
  if (node.$async !== undefined) throw new Error("the schema asks for an asynchronous check");
  const out: JsonObject = {};
  let openNames = false;
  for (const [key, value] of Object.entries(node)) {
    // Without inner ids every reference is relative to the root, which is what the cost estimate assumes.
    if (key === "$id" || key === "__proto__") continue;
    if (REFERENCES.has(key) && (typeof value !== "string" || !/^#(\/|$)/.test(value))) {
      throw new Error("the schema points outside itself or by name, which Koichi does not follow");
    }
    if (key === "pattern" && typeof value === "string" && !patternRuns(value)) {
      unchecked.push(value);
    } else if (LIST.has(key) && Array.isArray(value)) {
      out[key] = value.map((v) => walk(v, unchecked));
    } else if (MAP.has(key) && isObject(value)) {
      const entries = Object.entries(value).filter(([name]) => {
        if (key !== "patternProperties" || patternRuns(name)) return true;
        unchecked.push(name);
        openNames = true;
        return false;
      });
      out[key] = Object.fromEntries(entries.map(([name, v]) => [name, walk(v, unchecked)]));
    } else {
      out[key] = ONE.has(key) ? walk(value, unchecked) : value;
    }
  }
  // A name the dropped pattern would have matched must not be refused as unknown.
  if (openNames) {
    delete out.additionalProperties;
    delete out.unevaluatedProperties;
  }
  return out;
}

// References that fan out (a uses b twice, b uses c twice, …) make a tiny schema take exponential time to check.
function assertAffordable(root: JsonObject): void {
  const known = new Map<object, number>();
  const open = new Set<object>();
  const cost = (node: unknown): number => {
    if (!isObject(node) || open.has(node)) return 1;
    const seen = known.get(node);
    if (seen !== undefined) return seen;
    open.add(node);
    let total = 1;
    for (const [key, value] of Object.entries(node)) {
      if (DEFINITIONS.has(key)) continue;
      if (LIST.has(key) && Array.isArray(value)) for (const v of value) total += cost(v);
      else if (MAP.has(key) && isObject(value)) for (const v of Object.values(value)) total += cost(v);
      else if (ONE.has(key)) total += cost(value);
      else if (REFERENCES.has(key) && typeof value === "string") total += cost(target(root, value));
    }
    open.delete(node);
    if (total > MAX_CHECK_COST) throw new Error("the schema takes too long to check");
    known.set(node, total);
    return total;
  };
  cost(root);
}

function target(root: JsonObject, ref: string): unknown {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let node: unknown = root;
  for (const part of ref.slice(2).split("/")) {
    const key = decodeURIComponent(part).replace(/~1/g, "/").replace(/~0/g, "~");
    if (typeof node !== "object" || node === null) return undefined;
    node = (node as JsonObject)[key];
  }
  return node;
}
