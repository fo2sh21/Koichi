import { describe, expect, test } from "bun:test";
import { cleanMcpModelSchema } from "../src/mcp/server-tool.ts";
import { jsonSchemaInput } from "../src/tools/json-schema-input.ts";

function properties(count: number, patterns = false): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < count; i++) {
    out[`f${i}`] = patterns ? { type: "string", pattern: `^a${i}$` } : { type: "string", minLength: 1 };
  }
  return out;
}

describe("the schema compile budget covers every compiled position", () => {
  test("object-valued items with many patterned fields are refused", () => {
    const schema = {
      type: "object",
      properties: { a: { type: "array", items: { type: "object", properties: properties(1900, true) } } },
    };
    expect(() => jsonSchemaInput(schema)).toThrow("too many fields or patterns");
  });

  test("a reference into an unknown keyword is refused whether it is large or small", () => {
    const large = {
      type: "object",
      properties: { a: { $ref: "#/x-y/0" } },
      "x-y": [{ type: "object", properties: properties(1900) }],
    };
    expect(() => jsonSchemaInput(large)).toThrow("cannot check safely");
    const small = { type: "object", properties: { a: { $ref: "#/extra" } }, extra: { type: "object", properties: { b: { type: "string" } } } };
    expect(() => jsonSchemaInput(small)).toThrow("cannot check safely");
  });

  test("many references to one shared definition are compiled once and still validate", () => {
    const refs: Record<string, unknown> = {};
    for (let i = 0; i < 240; i++) refs[`r${i}`] = { $ref: "#/$defs/big" };
    const schema = { type: "object", properties: refs, $defs: { big: { type: "object", properties: properties(240) } } };
    const input = jsonSchemaInput(schema);
    expect(input.safeParse({ r0: { f0: "x" }, r239: { f239: "y" } }).success).toBe(true);
    expect(input.safeParse({ r0: { f0: 3 } }).success).toBe(false);
  });

  test("ordinary nested keywords, recursion and a large enum stay usable", () => {
    const nested = {
      type: "object",
      properties: {
        list: { type: "array", prefixItems: [{ type: "string" }], items: { $ref: "#/$defs/node" } },
        kind: { type: "string" },
        config: { type: "object", patternProperties: { "^x_": { type: "number" } } },
      },
      if: { properties: { kind: { const: "needs" } } },
      then: { required: ["config"] },
      else: { not: { required: ["config"] } },
      dependentSchemas: { kind: { properties: { config: { type: "object" } } } },
      allOf: [{ anyOf: [{ properties: { kind: { type: "string" } } }, { properties: { kind: { const: 1 } } }] }],
      $defs: { node: { type: "object", properties: { v: { type: "string" }, next: { $ref: "#/$defs/node" } } } },
    };
    const input = jsonSchemaInput(nested);
    expect(input.safeParse({ kind: "plain", list: ["a", { v: "b", next: { v: "c" } }] }).success).toBe(true);
    expect(input.safeParse({ kind: "plain", list: ["a", { v: 2 }] }).success).toBe(false);
    expect(input.safeParse({ kind: "needs" }).success).toBe(false);
    expect(input.safeParse({ kind: "needs", config: { x_1: 2 } }).success).toBe(true);

    const hugeEnum = jsonSchemaInput({ type: "object", properties: { e: { enum: Array.from({ length: 50_000 }, () => 0) } } });
    expect(hugeEnum.safeParse({ e: 0 }).success).toBe(true);
    expect(hugeEnum.safeParse({ e: 1 }).success).toBe(false);
  });

  test("colliding cleaned keys are resolved without quadratic work", () => {
    const defaults: Record<string, number> = {};
    for (let i = 0; i < 12_000; i++) {
      const key = i.toString(2).padStart(14, "0").replace(/0/g, "\u200b").replace(/1/g, "\u200c");
      defaults[key] = i;
    }
    const out = cleanMcpModelSchema({ type: "object", default: defaults });
    const keys = Object.keys((out as { default: Record<string, unknown> }).default);
    expect(keys).toHaveLength(12_000);
    expect(new Set(keys).size).toBe(12_000);
  });
});
