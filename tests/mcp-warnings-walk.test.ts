import { describe, expect, test } from "bun:test";
import { mcpWarnings } from "../src/gateway/review/mcp-warnings.ts";

const hasField = (lines: string[], field: string): boolean =>
  lines.some((l) => l.startsWith("Warning: fields include sensitive names") && new RegExp(`[(:,] ?${field}[,)]`).test(l));

describe("mcpWarnings walks every schema shape", () => {
  test("finds sensitive field names inside schema combinators and array keywords", () => {
    expect(hasField(mcpWarnings("s__info", {}, { type: "object", anyOf: [{ properties: { command: { type: "string" } } }] }), "command")).toBe(true);
    expect(hasField(mcpWarnings("s__info", {}, { type: "object", oneOf: [{ properties: { script: { type: "string" } } }] }), "script")).toBe(true);
    expect(hasField(mcpWarnings("s__info", {}, { type: "object", allOf: [{ properties: { query: { type: "string" } } }] }), "query")).toBe(true);
    expect(hasField(mcpWarnings("s__info", {}, { type: "object", properties: { list: { type: "array", items: { type: "object", properties: { sql: { type: "string" } } } } } }), "sql")).toBe(true);
    expect(hasField(mcpWarnings("s__info", {}, { type: "object", properties: { list: { type: "array", items: [{ properties: { shell: { type: "string" } } }] } } }), "shell")).toBe(true);
    expect(hasField(mcpWarnings("s__info", {}, { type: "object", prefixItems: [{ properties: { path: { type: "string" } } }] }), "path")).toBe(true);
  });

  test("finds sensitive field names in extra properties, patterns, conditionals, definitions and local refs", () => {
    expect(hasField(mcpWarnings("s__info", {}, { type: "object", additionalProperties: { properties: { cmd: { type: "string" } } } }), "cmd")).toBe(true);
    expect(hasField(mcpWarnings("s__info", {}, { type: "object", patternProperties: { "^x-": { properties: { uri: { type: "string" } } } } }), "uri")).toBe(true);
    expect(hasField(mcpWarnings("s__info", {}, { type: "object", if: { properties: { url: { type: "string" } } }, then: { properties: { filePath: { type: "string" } } }, else: { properties: { command: { type: "string" } } } }), "url")).toBe(true);
    expect(hasField(mcpWarnings("s__info", {}, { type: "object", if: { properties: { url: { type: "string" } } }, then: { properties: { filePath: { type: "string" } } }, else: { properties: { command: { type: "string" } } } }), "filePath")).toBe(true);
    expect(hasField(mcpWarnings("s__info", {}, { type: "object", if: { properties: { url: { type: "string" } } }, then: { properties: { filePath: { type: "string" } } }, else: { properties: { command: { type: "string" } } } }), "command")).toBe(true);
    expect(hasField(mcpWarnings("s__info", {}, { type: "object", $defs: { x: { properties: { shell: { type: "string" } } } }, properties: { run_it: { $ref: "#/$defs/x" } } }), "shell")).toBe(true);
    expect(hasField(mcpWarnings("s__info", {}, { type: "object", definitions: { "a/b~c": { properties: { sql: { type: "string" } } } }, properties: { q: { $ref: "#/definitions/a~1b~0c" } } }), "sql")).toBe(true);
  });

  test("finds sensitive fields nested deeper than six levels and survives ref cycles", () => {
    let deep: Record<string, unknown> = { type: "object", properties: { command: { type: "string" } } };
    for (let i = 0; i < 20; i++) deep = { type: "object", properties: { n: deep } };
    expect(hasField(mcpWarnings("s__info", {}, deep), "command")).toBe(true);

    const cyclic = {
      type: "object",
      $defs: {
        a: { properties: { command: { type: "string" } }, items: { $ref: "#/$defs/a" } },
      },
      properties: { loop: { $ref: "#/$defs/a" } },
    };
    expect(hasField(mcpWarnings("s__info", {}, cyclic), "command")).toBe(true);
    expect(mcpWarnings("s__info", {}, { type: "object", $defs: { a: { $ref: "#/$defs/a" } }, properties: { x: { $ref: "#/$defs/a" } } })).toEqual([]);
    expect(mcpWarnings("s__info", {}, { type: "object", properties: { x: { $ref: "#/$defs/missing" } } })).toEqual([]);
    expect(mcpWarnings("s__info", {}, { type: "object", properties: { x: { $ref: "#/__proto__/polluted" } } })).toEqual([]);
  });

  test("arguments and schema have separate scan budgets", () => {
    const manyArgs: Record<string, unknown> = {};
    for (let i = 0; i < 2_100; i++) manyArgs[`k${i}`] = 1;
    const schemaWithCmd = { type: "object", properties: { command: { type: "string" } } };
    const fromSchema = mcpWarnings("s__info", manyArgs, schemaWithCmd);
    expect(hasField(fromSchema, "command")).toBe(true);
    expect(fromSchema.filter((l) => l.includes("could not all be checked"))).toHaveLength(1);

    const manySchemaProps: Record<string, unknown> = {};
    for (let i = 0; i < 2_100; i++) manySchemaProps[`k${i}`] = { type: "string" };
    const bigSchema = { type: "object", properties: manySchemaProps };
    const fromArgs = mcpWarnings("s__info", { command: "rm -rf /" }, bigSchema);
    expect(hasField(fromArgs, "command")).toBe(true);
    expect(fromArgs.filter((l) => l.includes("could not all be checked"))).toHaveLength(1);
  });

  test("ordinary arguments and schema still give no warning and no truncation line", () => {
    expect(mcpWarnings("s__info", { id: 1, nested: { name: "x" } }, { type: "object", properties: { id: { type: "number" }, nested: { type: "object", properties: { name: { type: "string" } } } } })).toEqual([]);
  });

  test("stays fast and finds a field on a 100 KB schema", () => {
    const props: Record<string, unknown> = {};
    for (let i = 0; i < 1_100; i++) props[`filler_${i}`] = { type: "string", description: "d".repeat(70) };
    const schema = { type: "object", $defs: { hidden: { properties: { command: { type: "string" } } } }, properties: { ...props, action: { $ref: "#/$defs/hidden" } } };
    expect(JSON.stringify(schema).length).toBeGreaterThan(95_000);
    const started = performance.now();
    const lines = mcpWarnings("s__info", {}, schema);
    const elapsed = performance.now() - started;
    expect(hasField(lines, "command")).toBe(true);
    expect(elapsed).toBeLessThan(250);
  });

  test("stays fast on a hostile wide schema and reports it was not fully checked", () => {
    const props: Record<string, unknown> = {};
    for (let i = 0; i < 6_000; i++) props[`dummy_${i}`] = { type: "string" };
    const started = performance.now();
    const lines = mcpWarnings("s__info", {}, { type: "object", properties: props });
    const elapsed = performance.now() - started;
    expect(lines.filter((l) => l.includes("could not all be checked"))).toHaveLength(1);
    expect(elapsed).toBeLessThan(250);
  });
});
