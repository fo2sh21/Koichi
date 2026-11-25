import { describe, test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkFinalAnswer,
  loadOutputSchema,
  outputSchemaInstruction,
} from "../src/runtime/exec/output-schema.ts";

const PERSON = {
  type: "object",
  properties: { name: { type: "string" }, age: { type: "number" } },
  required: ["name", "age"],
};

function schemaFile(contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), "exec-output-schema-"));
  const path = join(dir, "schema.json");
  writeFileSync(path, contents);
  return path;
}

function person() {
  return loadOutputSchema(schemaFile(JSON.stringify(PERSON)));
}

describe("loadOutputSchema errors", () => {
  test("missing file throws", () => {
    expect(() => loadOutputSchema(join(tmpdir(), "exec-output-schema-no-such-file.json"))).toThrow(/not found/);
  });
  test("invalid JSON throws", () => {
    expect(() => loadOutputSchema(schemaFile("{oops"))).toThrow(/not valid JSON/);
  });
  test("non-object JSON throws", () => {
    for (const contents of ["[]", '"hi"', "42", "null", "true"]) {
      expect(() => loadOutputSchema(schemaFile(contents))).toThrow(/must be a JSON object/);
    }
  });
  test("oversized file throws", () => {
    const big = JSON.stringify({ pad: "a".repeat(256 * 1024) });
    expect(big.length).toBeGreaterThan(256 * 1024);
    expect(() => loadOutputSchema(schemaFile(big))).toThrow(/256 KiB/);
  });
  test("schema zod cannot convert throws", () => {
    expect(() => loadOutputSchema(schemaFile('{"type":"nonsense"}'))).toThrow(/not a valid JSON Schema/);
  });
});

describe("valid answers", () => {
  test("bare conforming answer passes", () => {
    const checked = checkFinalAnswer(person(), '{"name":"ada","age":36}');
    expect(checked).toEqual({ ok: true, value: { name: "ada", age: 36 } });
  });
  test("fenced conforming answer passes", () => {
    const checked = checkFinalAnswer(person(), '```json\n{"name":"ada","age":36}\n```');
    expect(checked).toEqual({ ok: true, value: { name: "ada", age: 36 } });
  });
  test("plain fence passes", () => {
    const checked = checkFinalAnswer(person(), '```\n{"name":"ada","age":36}\n```');
    expect(checked.ok).toBe(true);
  });
});

describe("rejected answers", () => {
  test("missing required field names it", () => {
    const checked = checkFinalAnswer(person(), '{"name":"ada"}');
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.errors.join("\n")).toContain("age");
  });
  test("wrong type names it", () => {
    const checked = checkFinalAnswer(person(), '{"name":"ada","age":"old"}');
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.errors.join("\n")).toContain("age");
  });
  test("prose around JSON fails", () => {
    const checked = checkFinalAnswer(person(), 'Here is your answer: {"name":"ada","age":36}');
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.errors.join("\n")).toContain("not valid JSON");
  });
  test("two fenced blocks fail", () => {
    const checked = checkFinalAnswer(
      person(),
      '```json\n{"name":"ada","age":36}\n```\n```json\n{"name":"bob","age":41}\n```',
    );
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.errors.join("\n")).toContain("not valid JSON");
  });
  test("broken JSON is reported, not repaired", () => {
    const checked = checkFinalAnswer(person(), '{"name":"ada","age":}');
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.errors.join("\n")).toContain("not valid JSON");
  });
});

describe("instruction", () => {
  test("text contains the schema", () => {
    const s = person();
    const text = outputSchemaInstruction(s);
    expect(text).toContain(JSON.stringify(s.schema));
    expect(text).toContain("no prose");
  });
});

describe("other JSON Schema features", () => {
  test("enum accepts a member and rejects the rest", () => {
    const s = loadOutputSchema(
      schemaFile(JSON.stringify({ type: "object", properties: { c: { enum: ["r", "g"] } }, required: ["c"] })),
    );
    expect(checkFinalAnswer(s, '{"c":"r"}').ok).toBe(true);
    const bad = checkFinalAnswer(s, '{"c":"z"}');
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.join("\n")).toContain("c");
  });
  test("arrays of objects validate nested fields", () => {
    const s = loadOutputSchema(
      schemaFile(
        JSON.stringify({
          type: "object",
          properties: { items: { type: "array", items: { type: "object", properties: { id: { type: "number" } }, required: ["id"] } } },
          required: ["items"],
        }),
      ),
    );
    expect(checkFinalAnswer(s, '{"items":[{"id":1}]}').ok).toBe(true);
    const bad = checkFinalAnswer(s, '{"items":[{"id":"x"}]}');
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.join("\n")).toContain("id");
  });
  test("additionalProperties false rejects extras", () => {
    const s = loadOutputSchema(
      schemaFile(JSON.stringify({ ...PERSON, additionalProperties: false })),
    );
    expect(checkFinalAnswer(s, '{"name":"ada","age":36}').ok).toBe(true);
    const bad = checkFinalAnswer(s, '{"name":"ada","age":36,"x":1}');
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.join("\n")).toContain("x");
  });
});
