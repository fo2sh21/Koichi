import { describe, expect, test } from "bun:test";
import { prepareArguments } from "../src/mcp/arguments.ts";
import { buildServerTool } from "../src/mcp/server-tool.ts";
import { jsonSchemaInput } from "../src/tools/json-schema-input.ts";

function props(count: number, patterns = false): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < count; i++) {
    out[`p${i}`] = patterns ? { type: "string", pattern: `^[a-z]+${i}$` } : { type: "string" };
  }
  return { type: "object", properties: out };
}

const runCall = async () => ({ text: "", isError: false });

describe("MCP schema compile cache and budget", () => {
  test("the same schema definition is compiled once and shared", () => {
    const schema = { type: "object", properties: { value: { type: "integer" } }, required: ["value"] };
    const first = jsonSchemaInput(JSON.parse(JSON.stringify(schema)));
    const second = jsonSchemaInput(JSON.parse(JSON.stringify(schema)));
    expect(second).toBe(first);
    expect(second.safeParse({ value: 2 }).success).toBe(true);
    expect(second.safeParse({ value: "x" }).success).toBe(false);
  });

  test("old compiled schemas are evicted when definitions change", () => {
    const firstSchema = { type: "object", properties: { first: { type: "string" } } };
    const first = jsonSchemaInput(firstSchema);
    for (let i = 0; i < 90; i++) {
      jsonSchemaInput({ type: "object", properties: { [`changed${i}`]: { type: "string" } } });
    }
    const again = jsonSchemaInput({ type: "object", properties: { first: { type: "string" } } });
    expect(again).not.toBe(first);
    expect(again.safeParse({ first: "ok" }).success).toBe(true);
  });

  test("300 plain properties and 30 ordinary patterns stay usable", () => {
    const plain = jsonSchemaInput(props(300));
    expect(plain.safeParse({ p0: "a", p299: "b" }).success).toBe(true);

    const patterned = jsonSchemaInput(props(30, true));
    expect(patterned.safeParse({ p0: "abc0", p29: "xyz29" }).success).toBe(true);
    expect(patterned.safeParse({ p0: "ABC" }).success).toBe(false);

    const out = prepareArguments({ name: "act", inputSchema: props(300) }, { p1: "x" });
    expect(out.ok).toBe(true);
  });

  test("an over-budget schema is reported unusable through the usual paths", () => {
    const heavy = props(1950, true);
    expect(() => jsonSchemaInput(heavy)).toThrow("too many fields or patterns");
    const prep = prepareArguments({ name: "heavy", inputSchema: heavy }, {});
    expect(prep.ok).toBe(false);
    if (!prep.ok) expect(prep.message).toBe("The tool's input schema cannot be used: the schema has too many fields or patterns to check safely.");
    const built = buildServerTool({
      server: "srv",
      state: {
        definition: { name: "heavy", description: "A heavy schema.", inputSchema: heavy },
        defHash: "a".repeat(64),
        status: "on",
        textChecked: true,
      },
      runCall,
    });
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.reason).toBe("the schema has too many fields or patterns to check safely");
  });
});
