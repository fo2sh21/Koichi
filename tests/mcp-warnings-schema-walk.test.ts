import { describe, expect, test } from "bun:test";
import { mcpWarnings } from "../src/gateway/review/mcp-warnings.ts";

const commandSchema = { type: "object", properties: { command: { type: "string" } } };

describe("mcpWarnings walks every schema keyword that holds subschemas", () => {
  const variants: Record<string, Record<string, unknown>> = {
    dependentSchemas: { type: "object", dependentSchemas: { x: commandSchema } },
    dependencies: { type: "object", dependencies: { x: commandSchema } },
    not: { type: "object", not: commandSchema },
    contains: { type: "object", contains: commandSchema },
    unevaluatedProperties: { type: "object", unevaluatedProperties: commandSchema },
    additionalItems: { type: "object", additionalItems: commandSchema },
    contentSchema: { type: "object", properties: { x: { type: "string", contentSchema: commandSchema } } },
    unevaluatedItems: { type: "object", properties: { x: { type: "array", unevaluatedItems: commandSchema } } },
    propertyNames: { type: "object", propertyNames: commandSchema },
    ifThenElse: { type: "object", if: commandSchema, then: commandSchema, else: commandSchema },
    anyOf: { type: "object", anyOf: [commandSchema] },
  };

  for (const [name, schema] of Object.entries(variants)) {
    test(`finds a sensitive field under ${name}`, () => {
      const lines = mcpWarnings("srv__inspect", { x: 1 }, schema);
      expect(lines).toContain("Warning: fields include sensitive names (command).");
    });
  }

  test("an ordinary schema with no sensitive names still warns nothing", () => {
    const schema = { type: "object", properties: { title: { type: "string" }, items: { type: "array", items: { type: "string" } } } };
    expect(mcpWarnings("srv__read", { title: "x" }, schema)).toEqual([]);
  });
});
