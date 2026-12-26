import { RE2JS } from "re2js";

export type JsonObject = Record<string, unknown>;

const MAX_SCHEMA_BYTES = 256 * 1024;
const MAX_SCHEMA_DEPTH = 64;
const MAX_PATTERN = 1000;
export const MAX_PATTERN_INPUT_CHARS = 20_000;
const PATTERN_TOO_LONG_MESSAGE = `the string is too long to check against the pattern (the limit is ${MAX_PATTERN_INPUT_CHARS} characters)`;
const MAX_CHECK_COST = 100_000;

const ONE = new Set(["not", "if", "then", "else", "items", "additionalItems", "unevaluatedItems", "contains", "contentSchema", "additionalProperties", "unevaluatedProperties", "propertyNames"]);
const LIST = new Set(["allOf", "anyOf", "oneOf", "prefixItems", "items"]);
const MAP = new Set(["properties", "patternProperties", "dependentSchemas", "$defs", "definitions", "dependencies"]);
export const REFERENCES = new Set(["$ref", "$dynamicRef"]);
const DEFINITIONS = new Set(["$defs", "definitions"]);

export function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function eachSubschema(node: JsonObject, visit: (child: JsonObject) => void): void {
  const items = node.items;
  if (Array.isArray(items)) {
    for (const item of items) if (isObject(item)) visit(item);
  } else if (isObject(items)) {
    visit(items);
  }
  for (const key of ONE) {
    if (key === "items") continue;
    const value = node[key];
    if (isObject(value)) visit(value);
  }
  for (const key of LIST) {
    if (key === "items") continue;
    const value = node[key];
    if (Array.isArray(value)) for (const item of value) if (isObject(item)) visit(item);
  }
  for (const key of MAP) {
    const map = node[key];
    if (!isObject(map)) continue;
    for (const value of Object.values(map)) if (isObject(value)) visit(value);
  }
}

export class PatternInputTooLongError extends Error {}

export function compileLinearPattern(pattern: string): RE2JS {
  const compiled = RE2JS.compile(RE2JS.translateRegExp(pattern));
  return {
    test(input: string | number[] | Uint8Array): boolean {
      if (typeof input === "string" && input.length > MAX_PATTERN_INPUT_CHARS) {
        throw new PatternInputTooLongError(PATTERN_TOO_LONG_MESSAGE);
      }
      return compiled.test(input);
    },
    toString(): string {
      return compiled.toString();
    },
  } as unknown as RE2JS;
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
  if (new TextEncoder().encode(JSON.stringify(raw)).length > MAX_SCHEMA_BYTES) throw new Error("the schema is too large");
  const unchecked: string[] = [];
  const drops = patternDrops(raw);
  const tainted = patternTaint(raw);
  const schema = walk(raw, unchecked, drops, tainted) as JsonObject;
  assertAffordable(schema);
  return { schema, unchecked };
}

function assertDepth(v: unknown, depth: number): void {
  if (typeof v !== "object" || v === null) return;
  if (depth > MAX_SCHEMA_DEPTH) throw new Error("the schema is nested too deeply");
  for (const child of Object.values(v)) assertDepth(child, depth + 1);
}

function patternDrops(root: JsonObject): Set<object> {
  const nodes: JsonObject[] = [];
  const seen = new Set<object>();
  const collect = (v: unknown): void => {
    if (!isObject(v) || seen.has(v)) return;
    seen.add(v);
    nodes.push(v);
    for (const value of Object.values(v)) {
      if (Array.isArray(value)) for (const item of value) collect(item);
      else collect(value);
    }
  };
  collect(root);
  const parents = new Map<object, Set<object>>();
  const link = (child: unknown, parent: JsonObject): void => {
    if (!isObject(child)) return;
    let set = parents.get(child);
    if (!set) parents.set(child, (set = new Set()));
    set.add(parent);
  };
  for (const node of nodes) {
    for (const key of ["allOf", "anyOf", "oneOf"]) {
      const list = node[key];
      if (Array.isArray(list)) for (const child of list) link(child, node);
    }
    for (const key of ["if", "then", "else"]) link(node[key], node);
    for (const key of ["dependentSchemas", "dependencies"]) {
      const map = node[key];
      if (isObject(map)) for (const child of Object.values(map)) link(child, node);
    }
    for (const key of REFERENCES) {
      const ref = node[key];
      if (typeof ref !== "string") continue;
      try {
        link(target(root, ref), node);
      } catch {
        // Bad references are reported when the schema is checked for cost.
      }
    }
  }
  const drops = new Set<object>();
  const queue: JsonObject[] = [];
  for (const node of nodes) {
    const pp = node.patternProperties;
    if (isObject(pp) && Object.keys(pp).some((name) => !patternRuns(name))) {
      drops.add(node);
      queue.push(node);
    }
  }
  for (let i = 0; i < queue.length; i++) {
    for (const parent of parents.get(queue[i]) ?? []) {
      if (drops.has(parent)) continue;
      drops.add(parent);
      queue.push(parent as JsonObject);
    }
  }
  return drops;
}

function patternTaint(root: JsonObject): Set<object> {
  const nodes = new Set<object>([root]);
  const parents = new Map<object, Set<object>>();
  const queue: JsonObject[] = [root];
  const add = (parent: JsonObject, child: unknown): void => {
    if (!isObject(child)) return;
    let set = parents.get(child);
    if (!set) parents.set(child, (set = new Set()));
    set.add(parent);
    if (nodes.has(child)) return;
    nodes.add(child);
    queue.push(child);
  };
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i];
    for (const key of ONE) add(node, node[key]);
    for (const key of LIST) {
      const value = node[key];
      if (Array.isArray(value)) for (const item of value) add(node, item);
      else add(node, value);
    }
    for (const key of MAP) {
      const value = node[key];
      if (isObject(value)) for (const child of Object.values(value)) add(node, child);
    }
    for (const key of REFERENCES) {
      const ref = node[key];
      if (typeof ref !== "string") continue;
      try {
        add(node, target(root, ref));
      } catch {
        // Bad references are reported when the schema is checked for cost.
      }
    }
  }
  const tainted = new Set<object>();
  const next: JsonObject[] = [];
  for (const node of nodes) {
    if (!isObject(node)) continue;
    const pattern = node.pattern;
    const patternProperties = node.patternProperties;
    const badPattern = typeof pattern === "string" && !patternRuns(pattern);
    const badName = isObject(patternProperties) && Object.keys(patternProperties).some((name) => !patternRuns(name));
    if (badPattern || badName) {
      tainted.add(node);
      next.push(node);
    }
  }
  for (let i = 0; i < next.length; i++) {
    for (const parent of parents.get(next[i]) ?? []) {
      if (tainted.has(parent)) continue;
      tainted.add(parent);
      next.push(parent as JsonObject);
    }
  }
  return tainted;
}

function declaresProto(node: JsonObject): boolean {
  for (const key of ["properties", "patternProperties", "dependentSchemas", "dependencies"]) {
    const map = node[key];
    if (isObject(map) && Object.hasOwn(map, "__proto__")) return true;
  }
  const required = node.required;
  if (Array.isArray(required) && required.includes("__proto__")) return true;
  const dependentRequired = node.dependentRequired;
  if (isObject(dependentRequired)) {
    if (Object.hasOwn(dependentRequired, "__proto__")) return true;
    for (const names of Object.values(dependentRequired)) {
      if (Array.isArray(names) && names.includes("__proto__")) return true;
    }
  }
  if (isObject(node.dependencies)) {
    for (const names of Object.values(node.dependencies)) {
      if (Array.isArray(names) && names.includes("__proto__")) return true;
    }
  }
  return false;
}

function walk(node: unknown, unchecked: string[], drops: Set<object>, tainted: Set<object>): unknown {
  if (!isObject(node)) return node;
  if (declaresProto(node)) throw new Error('the schema declares "__proto__", which is not allowed');
  if (node.$async !== undefined) throw new Error("the schema asks for an asynchronous check");
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(node)) {
    // Without inner ids every reference is relative to the root, which is what the cost estimate assumes.
    if (key === "$id" || key === "__proto__") continue;
    if (REFERENCES.has(key) && (typeof value !== "string" || !/^#(\/|$)/.test(value))) {
      throw new Error("the schema points outside itself or by name, which Koichi does not follow");
    }
    if (key === "pattern" && typeof value === "string" && !patternRuns(value)) {
      unchecked.push(value);
    } else if (LIST.has(key) && Array.isArray(value)) {
      out[key] = value.map((v) => walk(v, unchecked, drops, tainted));
    } else if (MAP.has(key) && isObject(value)) {
      const entries = Object.entries(value).filter(([name]) => {
        if (key !== "patternProperties" || patternRuns(name)) return true;
        unchecked.push(name);
        return false;
      });
      out[key] = Object.fromEntries(entries.map(([name, v]) => [name, walk(v, unchecked, drops, tainted)]));
    } else {
      out[key] = ONE.has(key) ? walk(value, unchecked, drops, tainted) : value;
    }
  }
  // A name the dropped pattern would have matched must not be refused as unknown.
  if (drops.has(node)) {
    delete out.additionalProperties;
    delete out.unevaluatedProperties;
  }
  if (isObject(node.not) && tainted.has(node.not)) delete out.not;
  if (isObject(node.if) && tainted.has(node.if)) {
    delete out.if;
    delete out.then;
    delete out.else;
  }
  if (Array.isArray(node.oneOf) && node.oneOf.some((branch) => isObject(branch) && tainted.has(branch))) {
    const branches = out.oneOf;
    if (Array.isArray(branches)) {
      delete out.oneOf;
      if (out.anyOf === undefined) out.anyOf = branches;
      else if (Array.isArray(out.allOf)) out.allOf = [...out.allOf, { anyOf: branches }];
      else if (out.allOf === undefined) out.allOf = [{ anyOf: branches }];
      else out.allOf = [out.allOf, { anyOf: branches }];
    }
  }
  if (isObject(node.contains) && tainted.has(node.contains)) delete out.maxContains;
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
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      throw new Error("the schema points to a reference Koichi cannot read");
    }
    const key = decoded.replace(/~1/g, "/").replace(/~0/g, "~");
    if (typeof node !== "object" || node === null || !Object.hasOwn(node, key)) {
      throw new Error("the schema points to a reference Koichi cannot find");
    }
    node = (node as JsonObject)[key];
  }
  return node;
}
