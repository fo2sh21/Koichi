import { describe, expect, test } from "bun:test";
import { schemaIssueDetail } from "../src/tools/contracts.ts";
import { jsonSchemaInput } from "../src/tools/json-schema-input.ts";

function issueText(schema: unknown, args: unknown): string {
  const parsed = jsonSchemaInput(schema).safeParse(args);
  return parsed.success ? "ok" : schemaIssueDetail(parsed.error.issues);
}

describe("pattern input length limit", () => {
  test("a string over 20000 characters is refused quickly and says it is too long to check", () => {
    const input = jsonSchemaInput({
      type: "object",
      properties: { s: { type: "string", pattern: "((a|b|c){20}){40}$" } },
    });
    expect(input.safeParse({ s: "a".repeat(800) }).success).toBe(true);
    const started = performance.now();
    const long = input.safeParse({ s: "a".repeat(20_001) });
    const elapsed = performance.now() - started;
    expect(long.success).toBe(false);
    expect(elapsed).toBeLessThan(50);
    if (!long.success) {
      const text = long.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
      expect(text).toContain("too long to check");
      expect(text).toContain("20000");
      expect(text).not.toContain("does not match");
    }

    const simple = jsonSchemaInput({
      type: "object",
      properties: { s: { type: "string", pattern: "^[a-z]+$" } },
    });
    const startedSimple = performance.now();
    const alsoLong = simple.safeParse({ s: "a".repeat(25_000) });
    expect(alsoLong.success).toBe(false);
    expect(performance.now() - startedSimple).toBeLessThan(100);
    if (!alsoLong.success) {
      expect(alsoLong.error.issues[0]!.message).toContain("too long to check");
      expect(alsoLong.error.issues[0]!.message).toContain("20000");
    }
  });

  test("long ordinary strings up to the limit still match and a mismatch is refused", () => {
    const schema = { type: "object", properties: { s: { type: "string", pattern: "^[a-z]+$" } } };
    expect(jsonSchemaInput(schema).safeParse({ s: "abc" }).success).toBe(true);
    expect(jsonSchemaInput(schema).safeParse({ s: "a".repeat(15_000) }).success).toBe(true);
    expect(jsonSchemaInput(schema).safeParse({ s: "a".repeat(20_000) }).success).toBe(true);
    expect(jsonSchemaInput(schema).safeParse({ s: "a1" }).success).toBe(false);
    expect(issueText(schema, { s: "x".repeat(20_001) })).toContain("20000");
  });

  test("a string over the limit is refused inside not and inside alternatives", () => {
    const notSchema = {
      type: "object",
      properties: { s: { not: { type: "string", pattern: "^[a-z]+$" } } },
    };
    expect(jsonSchemaInput(notSchema).safeParse({ s: "abc" }).success).toBe(false);
    expect(jsonSchemaInput(notSchema).safeParse({ s: "123" }).success).toBe(true);
    const longB = "b".repeat(20_001);
    const notLong = jsonSchemaInput(notSchema).safeParse({ s: longB });
    expect(notLong.success).toBe(false);
    if (!notLong.success) {
      expect(notLong.error.issues[0]!.message).toContain("too long to check");
      expect(notLong.error.issues[0]!.message).toContain("20000");
    }

    const anyOfSchema = {
      type: "object",
      properties: {
        s: { anyOf: [{ type: "string", pattern: "^x+$" }, { type: "string" }] },
      },
    };
    expect(jsonSchemaInput(anyOfSchema).safeParse({ s: "plain" }).success).toBe(true);
    const anyLong = jsonSchemaInput(anyOfSchema).safeParse({ s: "y".repeat(20_001) });
    expect(anyLong.success).toBe(false);
  });

  test("property names checked against patternProperties are bounded too", () => {
    const schema = {
      type: "object",
      patternProperties: { "^[a-z]+$": { type: "string" } },
      additionalProperties: true,
    };
    expect(jsonSchemaInput(schema).safeParse({ abc: "ok" }).success).toBe(true);
    const longKey = "a".repeat(25_000);
    const parsed = jsonSchemaInput(schema).safeParse({ [longKey]: "x" });
    expect(parsed.success).toBe(false);
  });
});
