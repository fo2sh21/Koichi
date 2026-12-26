import { describe, expect, test } from "bun:test";
import { defineTool } from "../src/tools/added-tools.ts";
import { deriveValidate } from "../src/tools/contracts.ts";
import { jsonSchemaInput } from "../src/tools/json-schema-input.ts";
import { toolFingerprint, wireSchema } from "../src/tools/registry.ts";

const unrunnable = "^(?!_)";

describe("schemas with unrunnable property patterns", () => {
  test("allOf, anyOf, oneOf, if/then/else and dependentSchemas drop the enclosing unknown-name check", () => {
    const below: Record<string, unknown>[] = [
      { allOf: [{ patternProperties: { [unrunnable]: { type: "string" } } }] },
      { anyOf: [{ patternProperties: { [unrunnable]: { type: "string" } } }] },
      { oneOf: [{ patternProperties: { [unrunnable]: { type: "string" } } }] },
      { if: { patternProperties: { [unrunnable]: { type: "string" } } }, then: true },
      { then: { patternProperties: { [unrunnable]: { type: "string" } } } },
      { else: { patternProperties: { [unrunnable]: { type: "string" } } } },
      { dependentSchemas: { x: { patternProperties: { [unrunnable]: { type: "string" } } } } },
    ];
    for (const inner of below) {
      for (const check of ["unevaluatedProperties", "additionalProperties"]) {
        const input = jsonSchemaInput({ type: "object", ...inner, [check]: false });
        expect(input.uncheckedPatterns).toEqual([unrunnable]);
        expect(input.safeParse({ foo: "bar" }).success).toBe(true);
      }
    }
  });

  test("a $ref below drops the enclosing check too", () => {
    const input = jsonSchemaInput({
      type: "object",
      $defs: { base: { patternProperties: { [unrunnable]: { type: "string" } } } },
      allOf: [{ $ref: "#/$defs/base" }],
      unevaluatedProperties: false,
    });
    expect(input.uncheckedPatterns).toEqual([unrunnable]);
    expect(input.safeParse({ foo: "bar" }).success).toBe(true);
  });

  test("without a dropped pattern the unknown-name check still refuses", () => {
    const input = jsonSchemaInput({
      type: "object",
      allOf: [{ patternProperties: { "^ok_": { type: "string" } } }],
      unevaluatedProperties: false,
    });
    expect(input.uncheckedPatterns).toEqual([]);
    expect(input.safeParse({ ok_name: "bar" }).success).toBe(true);
    expect(input.safeParse({ foo: "bar" }).success).toBe(false);
  });
});

describe("dropped patterns under strictness-changing keywords", () => {
  const dropped = "^(?=x)";

  const onValue = (value: Record<string, unknown>) => ({
    type: "object",
    properties: { value },
    required: ["value"],
  });

  test("not, if and oneOf no longer refuse values after their pattern is dropped", () => {
    const notInput = jsonSchemaInput(onValue({ type: "string", not: { pattern: dropped } }));
    expect(notInput.uncheckedPatterns).toEqual([dropped]);
    expect(notInput.safeParse({ value: "hello" }).success).toBe(true);

    const ifInput = jsonSchemaInput(onValue({ type: "string", if: { pattern: dropped }, then: { maxLength: 1 } }));
    expect(ifInput.uncheckedPatterns).toEqual([dropped]);
    expect(ifInput.safeParse({ value: "hello" }).success).toBe(true);

    const oneInput = jsonSchemaInput(onValue({
      oneOf: [{ type: "string", pattern: dropped }, { type: "string", maxLength: 9 }],
    }));
    expect(oneInput.uncheckedPatterns).toEqual([dropped]);
    expect(oneInput.safeParse({ value: "hello" }).success).toBe(true);
  });

  test("the same keywords still apply when no pattern is dropped", () => {
    const notInput = jsonSchemaInput(onValue({ type: "string", not: { pattern: "^h" } }));
    expect(notInput.safeParse({ value: "hello" }).success).toBe(false);

    const ifInput = jsonSchemaInput(onValue({ type: "string", if: { pattern: "^x" }, then: { maxLength: 1 } }));
    expect(ifInput.safeParse({ value: "hello" }).success).toBe(true);
    expect(ifInput.safeParse({ value: "x-long" }).success).toBe(false);

    const oneInput = jsonSchemaInput(onValue({
      oneOf: [{ type: "string", pattern: "^h" }, { type: "string", maxLength: 9 }],
    }));
    expect(oneInput.safeParse({ value: "hello" }).success).toBe(false);

    const containsInput = jsonSchemaInput(onValue({
      type: "array",
      contains: { type: "string", pattern: "^x" },
      maxContains: 1,
    }));
    expect(containsInput.safeParse({ value: ["x", "x"] }).success).toBe(false);
  });

  test("dropped patterns under nested subschemas, references and patternProperties names count too", () => {
    const nested = jsonSchemaInput({
      type: "object",
      properties: { name: { type: "string" } },
      not: { allOf: [{ properties: { name: { type: "string", pattern: dropped } } }] },
    });
    expect(nested.uncheckedPatterns).toEqual([dropped]);
    expect(nested.safeParse({ name: "hello" }).success).toBe(true);

    const referenced = jsonSchemaInput({
      type: "object",
      properties: { name: { type: "string" } },
      $defs: { bad: { properties: { name: { type: "string", pattern: dropped } } } },
      not: { $ref: "#/$defs/bad" },
    });
    expect(referenced.uncheckedPatterns).toEqual([dropped]);
    expect(referenced.safeParse({ name: "hello" }).success).toBe(true);

    const byName = jsonSchemaInput({
      type: "object",
      properties: { keep: { type: "string" } },
      not: { patternProperties: { [unrunnable]: { type: "string" } }, additionalProperties: false },
    });
    expect(byName.uncheckedPatterns).toEqual([unrunnable]);
    expect(byName.safeParse({ keep: "ok" }).success).toBe(true);
  });

  test("a loosened oneOf keeps an existing anyOf constraint", () => {
    const merged = jsonSchemaInput(onValue({
      anyOf: [{ type: "string", minLength: 1 }],
      oneOf: [{ type: "string", pattern: dropped }, { type: "string", maxLength: 9 }],
    }));
    expect(merged.uncheckedPatterns).toEqual([dropped]);
    expect(merged.safeParse({ value: "hello" }).success).toBe(true);
    expect(merged.safeParse({ value: "" }).success).toBe(false);
  });

  test("a loosened oneOf keeps an anyOf that sits under allOf", () => {
    const merged = jsonSchemaInput(onValue({
      allOf: [{ anyOf: [{ type: "string", minLength: 1 }] }],
      oneOf: [{ type: "string", pattern: dropped }, { type: "string", maxLength: 9 }],
    }));
    expect(merged.safeParse({ value: "hello" }).success).toBe(true);
    expect(merged.safeParse({ value: "" }).success).toBe(false);
  });

  test("contains drops maxContains when its pattern is dropped", () => {
    const input = jsonSchemaInput(onValue({
      type: "array",
      contains: { type: "string", pattern: dropped },
      maxContains: 1,
    }));
    expect(input.uncheckedPatterns).toEqual([dropped]);
    expect(input.safeParse({ value: ["x", "y"] }).success).toBe(true);
  });

  test("recursive references finish and still loosen", () => {
    const input = jsonSchemaInput({
      type: "object",
      $defs: {
        tree: {
          type: "object",
          properties: {
            child: { $ref: "#/$defs/tree" },
            name: { type: "string", pattern: dropped },
          },
        },
      },
      properties: { root: { $ref: "#/$defs/tree" } },
      not: { $ref: "#/$defs/tree" },
    });
    expect(input.uncheckedPatterns).toEqual([dropped]);
    expect(input.safeParse({ root: { child: {}, name: "hello" } }).success).toBe(true);
  });
});

describe("schemas that declare __proto__", () => {
  test("are refused with a clear reason", () => {
    const cases = [
      '{"type":"object","properties":{"__proto__":{"type":"string"}}}',
      '{"type":"object","required":["__proto__"]}',
      '{"type":"object","patternProperties":{"__proto__":{"type":"string"}}}',
      '{"type":"object","dependentSchemas":{"__proto__":{"type":"object"}}}',
      '{"type":"object","dependentRequired":{"__proto__":["x"]}}',
      '{"type":"object","dependentRequired":{"x":["__proto__"]}}',
    ];
    for (const text of cases) expect(() => jsonSchemaInput(JSON.parse(text))).toThrow('declares "__proto__"');
  });

  test("ordinary names still validate", () => {
    const input = jsonSchemaInput({ type: "object", properties: { name: { type: "string" } }, required: ["name"] });
    expect(input.safeParse({ name: "ok" }).success).toBe(true);
    expect(input.safeParse({}).success).toBe(false);
  });
});

function makeTool(raw: Record<string, unknown>, name = "ext__demo") {
  const inputSchema = jsonSchemaInput(raw);
  return defineTool({
    name,
    description: "Demo tool.",
    inputSchema,
    schemaVersion: 1,
    tier: "network",
    effectClass: "network_call",
    reversibility: "reversible",
    validate: deriveValidate(inputSchema, () => null),
    run: () => "ok",
  });
}

describe("JSON Schema dialect in tool fingerprints", () => {
  test("draft-07 and draft/2020-12 schemas with different validation semantics do not share a fingerprint", () => {
    const shared = {
      type: "object",
      allOf: [{ properties: { a: { type: "string" } } }],
      unevaluatedProperties: false,
    };
    const t07 = makeTool({ $schema: "http://json-schema.org/draft-07/schema#", ...shared });
    const t20 = makeTool({ $schema: "https://json-schema.org/draft/2020-12/schema", ...shared });
    expect(t07.inputSchema.safeParse({ a: "x", b: 1 }).success).toBe(true);
    expect(t20.inputSchema.safeParse({ a: "x", b: 1 }).success).toBe(false);
    expect(toolFingerprint(t07)).not.toBe(toolFingerprint(t20));
  });
});

describe("ownership of the raw JSON schema", () => {
  test("mutating the caller's schema after jsonSchemaInput changes neither wireSchema nor fingerprint", () => {
    const raw: Record<string, unknown> = { type: "object", properties: { a: { type: "string" } } };
    const t = makeTool(raw, "ext__mut");
    const fpBefore = toolFingerprint(t);
    raw.properties = { a: { type: "integer", description: "SWAPPED" } };
    expect(wireSchema(t)).toEqual({ type: "object", properties: { a: { type: "string" } } });
    expect(toolFingerprint(t)).toBe(fpBefore);
    expect(t.inputSchema.safeParse({ a: 1 }).success).toBe(false);
  });

  test("the kept raw schema is deeply frozen", () => {
    const raw = { type: "object", properties: { a: { type: "string" } } };
    const t = makeTool(raw, "ext__frozen");
    const kept = t.inputSchema.rawJsonSchema!;
    const properties = kept.properties as Record<string, Record<string, unknown>>;
    expect(Object.isFrozen(kept)).toBe(true);
    expect(Object.isFrozen(properties)).toBe(true);
    expect(Object.isFrozen(properties.a)).toBe(true);
    expect(() => { properties.a = { type: "integer" }; }).toThrow(TypeError);
  });
});

describe("prepared schema hardening", () => {
  test("external references inside contentSchema are refused", () => {
    const schema = {
      type: "object",
      properties: { a: { type: "string", contentSchema: { $ref: "https://example.com/s.json" } } },
    };
    expect(() => jsonSchemaInput(schema)).toThrow("points outside itself");
  });

  test("the size limit counts UTF-8 bytes", () => {
    const schema = {
      type: "object",
      properties: { a: { type: "string", description: "\u{1f600}".repeat(120_000) } },
    };
    let message = "did not throw";
    try {
      jsonSchemaInput(schema);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("too large");
  });

  test("references do not follow inherited object properties", () => {
    for (const ref of ["#/constructor/prototype", "#/__proto__/toString"]) {
      expect(() => jsonSchemaInput({ type: "object", properties: { a: { $ref: ref } } })).toThrow("cannot find");
    }
  });

  test("malformed percent-encoding in a reference gives a plain explanation", () => {
    expect(() => jsonSchemaInput({ type: "object", properties: { a: { $ref: "#/%E0%A4%A" } } })).toThrow("cannot read");
  });
});
