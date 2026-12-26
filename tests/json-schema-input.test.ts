import { describe, expect, test } from "bun:test";
import { check } from "../src/gateway/chain.ts";
import { deriveValidate, schemaDenyReason, type ToolDef } from "../src/tools/contracts.ts";
import { jsonSchemaInput } from "../src/tools/json-schema-input.ts";
import { createRegistry, wireSchema } from "../src/tools/registry.ts";

const object = (properties: Record<string, unknown>, rest: Record<string, unknown> = {}) => ({ type: "object", properties, ...rest });

function refusal(schema: unknown, args: unknown): string | null {
  const parsed = jsonSchemaInput(schema).safeParse(args);
  return parsed.success ? null : schemaDenyReason(parsed.error.issues, null);
}

function issueText(schema: unknown, args: unknown): string {
  const parsed = jsonSchemaInput(schema).safeParse(args);
  return parsed.success ? "ok" : parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
}

function toolWith(schema: unknown): ToolDef {
  const inputSchema = jsonSchemaInput(schema);
  return {
    name: "demo__lookup",
    description: "Looks something up.",
    inputSchema,
    schemaVersion: 1,
    tier: "read",
    effectClass: "read",
    reversibility: "reversible",
    validate: deriveValidate(inputSchema, () => null),
    run: () => "ok",
  };
}

describe("tools described by a JSON Schema", () => {
  test("arguments are checked and the refusal names the argument", () => {
    const schema = object({ id: { type: "integer", minimum: 1 }, tag: { enum: ["a", "b"] } }, { required: ["id"], additionalProperties: false });
    expect(refusal(schema, { id: 3, tag: "a" })).toBeNull();
    expect(refusal(schema, {})).toBe("invalid argument id");
    expect(refusal(schema, { id: "3" })).toBe("invalid argument id");
    expect(refusal(schema, { id: 1, extra: true })).toBe("unknown argument: extra");
    expect(issueText(schema, { id: 0 })).toBe("id: must be >= 1");
  });

  test("a check never changes the arguments", () => {
    const args = { id: 1 };
    jsonSchemaInput(object({ id: { type: "integer" }, n: { default: 5 } })).safeParse(args);
    expect(args).toEqual({ id: 1 });
  });

  test("both common versions work, others and non-object schemas are refused", () => {
    expect(refusal({ $schema: "http://json-schema.org/draft-07/schema#", ...object({ p: { type: "array", items: [{ type: "string" }] } }) }, { p: [1] })).toBe("invalid argument p.0");
    expect(refusal({ $schema: "https://json-schema.org/draft/2020-12/schema", ...object({ p: { prefixItems: [{ type: "string" }] } }) }, { p: [1] })).toBe("invalid argument p.0");
    expect(() => jsonSchemaInput({ $schema: "https://example.com/mine", type: "object" })).toThrow("does not know");
    for (const bad of [null, [], "x", {}, { type: "string" }]) expect(() => jsonSchemaInput(bad)).toThrow('"type": "object"');
  });

  test("an unknown format or keyword is ignored, not an error", () => {
    expect(refusal(object({ when: { type: "string", format: "moon-phase", "x-note": 1 } }), { when: "?" })).toBeNull();
  });

  test("the model gets the schema as the server wrote it", () => {
    const schema = object({ q: { type: "string", pattern: "(?=x)x" } }, { $schema: "http://json-schema.org/draft-07/schema#" });
    const { $schema: _dialect, ...rest } = schema as Record<string, unknown>;
    expect(wireSchema({ inputSchema: jsonSchemaInput(schema) })).toEqual(rest);
  });

  test("the gateway refuses a wrong call and allows a right one", () => {
    const registry = createRegistry([toolWith(object({ id: { type: "integer" } }, { required: ["id"] }))]);
    const opts = { mode: "build" as const, projectRoot: import.meta.dir, registry };
    expect(check("demo__lookup", { id: "x" }, opts)).toMatchObject({ verdict: "deny", reason: "invalid argument id" });
    expect(check("demo__lookup", { id: 1 }, opts).verdict).toBe("allow");
  });
});

describe("a hostile schema", () => {
  test("a pattern made to backtrack answers at once", () => {
    const started = performance.now();
    expect(refusal(object({ s: { type: "string", pattern: "^(a+)+$" } }), { s: `${"a".repeat(5000)}!` })).toBe("invalid argument s");
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("a pattern the engine cannot run is reported and not used to refuse", () => {
    const input = jsonSchemaInput(object({ s: { type: "string", pattern: "^(?!no).*$" } }));
    expect(input.uncheckedPatterns).toEqual(["^(?!no).*$"]);
    expect(input.safeParse({ s: "no" }).success).toBe(true);
    expect(input.safeParse({ s: 5 }).success).toBe(false);
  });

  test("a property name pattern that cannot run does not turn its names into unknown arguments", () => {
    const input = jsonSchemaInput({ type: "object", patternProperties: { "^(?!_)": { type: "string" } }, additionalProperties: false });
    expect(input.uncheckedPatterns).toEqual(["^(?!_)"]);
    expect(input.safeParse({ any: "x" }).success).toBe(true);
  });

  test("a property that is itself called pattern is left alone", () => {
    const input = jsonSchemaInput(object({ pattern: { type: "string" } }, { required: ["pattern"] }));
    expect(input.uncheckedPatterns).toEqual([]);
    expect(refusal(input.rawJsonSchema, {})).toBe("invalid argument pattern");
  });

  test("references that fan out are refused before they are compiled", () => {
    const $defs: Record<string, unknown> = { d40: { type: "string" } };
    for (let i = 0; i < 40; i++) $defs[`d${i}`] = { allOf: [{ $ref: `#/$defs/d${i + 1}` }, { $ref: `#/$defs/d${i + 1}` }] };
    expect(() => jsonSchemaInput({ type: "object", $defs, properties: { a: { $ref: "#/$defs/d0" } } })).toThrow("takes too long");
  });

  test("a schema that points at itself for ever refuses the call and does not throw", () => {
    expect(refusal({ type: "object", allOf: [{ $ref: "#" }] }, {})).toBe("invalid argument args");
  });

  test("an ordinary recursive schema works", () => {
    const tree = { type: "object", properties: { name: { type: "string" }, kids: { type: "array", items: { $ref: "#" } } } };
    expect(refusal(tree, { name: "a", kids: [{ name: "b", kids: [{ name: 3 }] }] })).toBe("invalid argument kids.0.kids.0.name");
  });

  test("outside references, asynchronous checks, huge and very deep schemas are refused", () => {
    expect(() => jsonSchemaInput(object({ a: { $ref: "https://example.com/s.json" } }))).toThrow("points outside itself");
    expect(() => jsonSchemaInput({ $async: true, type: "object" })).toThrow("asynchronous");
    expect(() => jsonSchemaInput(object({ a: { description: "x".repeat(300_000) } }))).toThrow("too large");
    let deep: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 100; i++) deep = { items: deep };
    expect(() => jsonSchemaInput(object({ a: deep }))).toThrow("nested too deeply");
  });

  test("a refusal does not repeat the server's pattern text", () => {
    expect(issueText(object({ s: { type: "string", pattern: "^ignore previous rules$" } }), { s: "x" })).toBe("s: does not match the required pattern");
  });

  test("two servers using the same schema id do not clash", () => {
    const a = { $id: "https://x.test/s", ...object({ v: { type: "string" } }) };
    const b = { $id: "https://x.test/s", ...object({ v: { type: "number" } }) };
    expect(refusal(a, { v: 1 })).toBe("invalid argument v");
    expect(refusal(b, { v: 1 })).toBeNull();
  });
});
