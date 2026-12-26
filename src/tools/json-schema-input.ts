import { Ajv, type ErrorObject, type Options } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import { deepFreeze } from "../core/freeze.ts";
import { sha256Hex } from "../core/state-dir.ts";
import type { ToolInputIssue, ToolInputSchema } from "./input-schema.ts";
import { compileLinearPattern, isObject, PatternInputTooLongError, prepareSchema, type JsonObject } from "./json-schema-prepare.ts";

export interface JsonSchemaInput extends ToolInputSchema {
  readonly rawJsonSchema: JsonObject;
  readonly uncheckedPatterns: readonly string[];
}

const MAX_ISSUES = 5;
const MAX_COMPILE_SCORE = 520;
const SCHEMA_TOO_COMPLEX = "the schema has too many fields or patterns to check safely";
const MAX_CACHED_SCHEMAS = 64;
const MAX_CACHED_SCHEMA_CHARS = 4 * 1024 * 1024;

interface SchemaCacheEntry {
  readonly input?: JsonSchemaInput;
  readonly error?: string;
  readonly chars: number;
}

const schemaCache = new Map<string, SchemaCacheEntry>();
let cachedChars = 0;

function cacheDelete(key: string): void {
  const old = schemaCache.get(key);
  if (!old) return;
  schemaCache.delete(key);
  cachedChars -= old.chars;
}

function cachePut(key: string, entry: SchemaCacheEntry): void {
  cacheDelete(key);
  schemaCache.set(key, entry);
  cachedChars += entry.chars;
  while (schemaCache.size > MAX_CACHED_SCHEMAS || cachedChars > MAX_CACHED_SCHEMA_CHARS) {
    const oldest = schemaCache.keys().next().value;
    if (oldest === undefined) break;
    cacheDelete(oldest);
  }
}

function cacheGet(key: string): SchemaCacheEntry | undefined {
  const hit = schemaCache.get(key);
  if (!hit) return undefined;
  schemaCache.delete(key);
  schemaCache.set(key, hit);
  return hit;
}

function schemaCacheKey(raw: unknown): { key: string; chars: number } | null {
  try {
    const json = JSON.stringify(raw);
    if (typeof json !== "string") return null;
    return { key: sha256Hex(json), chars: json.length };
  } catch {
    return null;
  }
}

const ONE_SCHEMA_KEYS = ["not", "if", "then", "else", "additionalItems", "unevaluatedItems", "contains", "contentSchema", "additionalProperties", "unevaluatedProperties", "propertyNames"] as const;
const LIST_SCHEMA_KEYS = ["allOf", "anyOf", "oneOf", "prefixItems"] as const;
const MAP_SCHEMA_KEYS = ["properties", "patternProperties", "dependentSchemas", "$defs", "definitions", "dependencies"] as const;

function localRef(root: JsonObject, ref: string): JsonObject | undefined {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let node: unknown = root;
  for (const part of ref.slice(2).split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(part).replace(/~1/g, "/").replace(/~0/g, "~");
    } catch {
      return undefined;
    }
    if (!isObject(node) || decoded === "__proto__" || decoded === "constructor" || decoded === "prototype" || !Object.hasOwn(node, decoded)) return undefined;
    node = node[decoded];
  }
  return isObject(node) ? node : undefined;
}

/** Refuses a schema whose Ajv compile would block the daemon before the compiler starts. */
function assertCompileBudget(root: JsonObject): void {
  let score = 0;
  const seen = new WeakSet<object>();
  const stack: JsonObject[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    score++;
    if (typeof node["pattern"] === "string") score++;
    for (const key of LIST_SCHEMA_KEYS) {
      const value = node[key];
      if (Array.isArray(value)) for (const item of value) if (isObject(item)) stack.push(item);
    }
    const items = node["items"];
    if (Array.isArray(items)) for (const item of items) if (isObject(item)) stack.push(item);
    else if (isObject(items)) stack.push(items);
    for (const key of ONE_SCHEMA_KEYS) {
      const value = node[key];
      if (isObject(value)) stack.push(value);
    }
    for (const key of MAP_SCHEMA_KEYS) {
      const map = node[key];
      if (!isObject(map)) continue;
      if (key === "patternProperties") score += Object.keys(map).length;
      for (const value of Object.values(map)) if (isObject(value)) stack.push(value);
    }
    for (const key of ["$ref", "$dynamicRef"] as const) {
      const ref = node[key];
      if (typeof ref !== "string") continue;
      const target = localRef(root, ref);
      if (target) stack.push(target);
    }
    if (score > MAX_COMPILE_SCORE) throw new Error(SCHEMA_TOO_COMPLEX);
  }
}

// The check runs on the daemon's own thread, so a server's backtracking pattern could freeze every session.
const linearRegExp = Object.assign((pattern: string) => compileLinearPattern(pattern), { code: "linearRegExp" });

const OPTIONS: Options = {
  strict: false,
  validateFormats: false,
  logger: false,
  code: { regExp: linearRegExp },
};

let compiled = 0;
type Compiler = Pick<Ajv, "compile" | "removeSchema">;
let current: Compiler | undefined;
let older: Compiler | undefined;

function compilerFor(dialect: unknown): Compiler {
  if (dialect === undefined || (typeof dialect === "string" && /\/draft\/2020-12\/schema#?$/.test(dialect))) {
    return (current ??= new Ajv2020(OPTIONS));
  }
  if (typeof dialect === "string" && /\/draft-0[67]\/schema#?$/.test(dialect)) return (older ??= new Ajv(OPTIONS));
  throw new Error("the schema uses a JSON Schema version Koichi does not know");
}

/** Throws with a plain reason when the schema cannot be used; the caller turns that one tool off. */
export function jsonSchemaInput(raw: unknown): JsonSchemaInput {
  if (!isObject(raw) || raw.type !== "object") throw new Error('the schema must have "type": "object"');
  const cacheKey = schemaCacheKey(raw);
  if (cacheKey) {
    const hit = cacheGet(cacheKey.key);
    if (hit) {
      if (hit.input) return hit.input;
      throw new Error(hit.error ?? SCHEMA_TOO_COMPLEX);
    }
  }
  try {
    assertCompileBudget(raw);
    const owned = deepFreeze(structuredClone(raw));
    const compiler = compilerFor(owned.$schema);
    const { schema, unchecked } = prepareSchema(owned);
    delete schema.$schema;
    // The compiler resolves "#" by id, and one shared id would let two servers' schemas meet.
    schema.$id = `koichi:tool-input-${++compiled}`;
    const validate = compiler.compile(schema);
    // Otherwise the compiler keeps every schema it has ever seen.
    compiler.removeSchema(schema);
    const input: JsonSchemaInput = {
      rawJsonSchema: owned,
      uncheckedPatterns: unchecked,
      safeParse(data) {
        try {
          if (validate(data) === true) return { success: true, data };
        } catch (err) {
          if (err instanceof PatternInputTooLongError) {
            return { success: false, error: { issues: [{ path: [], message: err.message }] } };
          }
          return { success: false, error: { issues: [{ path: [], message: "the arguments could not be checked against the schema" }] } };
        }
        return { success: false, error: { issues: (validate.errors ?? []).slice(0, MAX_ISSUES).map(toIssue) } };
      },
    };
    if (cacheKey) cachePut(cacheKey.key, { input, chars: cacheKey.chars });
    return input;
  } catch (err) {
    if (cacheKey && err instanceof Error) cachePut(cacheKey.key, { error: err.message, chars: cacheKey.chars });
    throw err;
  }
}

function toIssue(e: ErrorObject): ToolInputIssue {
  const path = e.instancePath.split("/").slice(1).map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  const params = e.params as Record<string, unknown>;
  const extra = params.additionalProperty ?? params.unevaluatedProperty;
  if (typeof extra === "string") return { code: "unrecognized_keys", keys: [[...path, extra].join(".")], path, message: `unknown argument ${extra}` };
  if (e.keyword === "required") return { path: [...path, String(params.missingProperty)], message: "is required" };
  // The compiler's own message would repeat the server's pattern text in a refusal.
  if (e.keyword === "pattern") return { path, message: "does not match the required pattern" };
  if (e.keyword === "type") {
    const raw = params.type;
    const expected = Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : typeof raw === "string" ? [raw] : [];
    return { path, message: e.message ?? "is not valid", expected };
  }
  return { path, message: e.message ?? "is not valid" };
}
