import { Ajv, type ErrorObject, type Options } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import { deepFreeze } from "../core/freeze.ts";
import type { ToolInputIssue, ToolInputSchema } from "./input-schema.ts";
import { compileLinearPattern, isObject, PatternInputTooLongError, prepareSchema, type JsonObject } from "./json-schema-prepare.ts";

export interface JsonSchemaInput extends ToolInputSchema {
  readonly rawJsonSchema: JsonObject;
  readonly uncheckedPatterns: readonly string[];
}

const MAX_ISSUES = 5;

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
  const owned = deepFreeze(structuredClone(raw));
  const compiler = compilerFor(owned.$schema);
  const { schema, unchecked } = prepareSchema(owned);
  delete schema.$schema;
  // The compiler resolves "#" by id, and one shared id would let two servers' schemas meet.
  schema.$id = `koichi:tool-input-${++compiled}`;
  const validate = compiler.compile(schema);
  // Otherwise the compiler keeps every schema it has ever seen.
  compiler.removeSchema(schema);
  return {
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
