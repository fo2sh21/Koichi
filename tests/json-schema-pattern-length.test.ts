import { describe, expect, test } from "bun:test";
import { schemaIssueDetail } from "../src/tools/contracts.ts";
import { jsonSchemaInput } from "../src/tools/json-schema-input.ts";

function issueText(schema: unknown, args: unknown): string {
  const parsed = jsonSchemaInput(schema).safeParse(args);
  return parsed.success ? "ok" : schemaIssueDetail(parsed.error.issues);
}

describe("pattern input length limit", () => {
  test("a long string is refused quickly with a clear message and is not let through", () => {
    const input = jsonSchemaInput({
      type: "object",
      properties: { s: { type: "string", pattern: "((a|b|c){20}){40}$" } },
    });
    input.safeParse({ s: "short" });
    const started = performance.now();
    const long = input.safeParse({ s: "a".repeat(20_000) });
    const elapsed = performance.now() - started;
    expect(long.success).toBe(false);
    expect(elapsed).toBeLessThan(50);
    if (!long.success) {
      const text = long.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
      expect(text).toContain("2000");
      expect(text.toLowerCase()).toContain("characters");
    }

    const simple = jsonSchemaInput({
      type: "object",
      properties: { s: { type: "string", pattern: "^[a-z]+$" } },
    });
    const startedSimple = performance.now();
    const alsoLong = simple.safeParse({ s: "a".repeat(10_000) });
    expect(alsoLong.success).toBe(false);
    expect(performance.now() - startedSimple).toBeLessThan(100);
    if (!alsoLong.success) {
      expect(alsoLong.error.issues[0]!.message).toContain("2000");
    }
  });

  test("a normal string within the limit still matches and a mismatching one is refused", () => {
    const schema = { type: "object", properties: { s: { type: "string", pattern: "^[a-z]+$" } } };
    expect(jsonSchemaInput(schema).safeParse({ s: "abc" }).success).toBe(true);
    expect(jsonSchemaInput(schema).safeParse({ s: "a".repeat(2000) }).success).toBe(true);
    expect(jsonSchemaInput(schema).safeParse({ s: "a1" }).success).toBe(false);
    expect(issueText(schema, { s: "x".repeat(2001) })).toContain("2000");
  });

  test("property names checked against patternProperties are bounded too", () => {
    const schema = {
      type: "object",
      patternProperties: { "^[a-z]+$": { type: "string" } },
      additionalProperties: true,
    };
    expect(jsonSchemaInput(schema).safeParse({ abc: "ok" }).success).toBe(true);
    const longKey = "a".repeat(5_000);
    const parsed = jsonSchemaInput(schema).safeParse({ [longKey]: "x" });
    expect(parsed.success).toBe(false);
  });
});
