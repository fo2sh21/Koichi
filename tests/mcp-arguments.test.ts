import { describe, expect, test } from "bun:test";
import { MAX_ERROR_SCHEMA_CHARS, prepareArguments } from "../src/mcp/arguments.ts";

const def = (inputSchema: Record<string, unknown>) => ({ name: "t", inputSchema });
const schema = {
  type: "object",
  properties: {
    count: { type: "integer" },
    nested: { type: "object", properties: { flags: { type: "array", items: { type: "boolean" } } } },
  },
  required: ["count"],
  additionalProperties: false,
};

describe("mcp prepareArguments", () => {
  test("accepts valid args", () => {
    const out = prepareArguments(def(schema), { count: 2, nested: { flags: [true] } });
    expect(out.ok).toBe(true);
  });

  test("corrects string numbers and booleans within nested containers", () => {
    const out = prepareArguments(def(schema), { count: "2", nested: { flags: ["true", "false"] } });
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.args).toEqual({ count: 2, nested: { flags: [true, false] } });
  });

  test("JSON text for objects and single values for lists", () => {
    const jsonDef = def({
      type: "object",
      properties: {
        filter: { type: "object", properties: { state: { type: "string" } } },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["filter"],
      additionalProperties: false,
    });
    const fromJson = prepareArguments(jsonDef, { filter: "{\"state\":\"open\"}", tags: "bug" });
    expect(fromJson.ok).toBe(true);
    if (fromJson.ok) expect(fromJson.args).toEqual({ filter: { state: "open" }, tags: ["bug"] });
    const fromList = prepareArguments(jsonDef, { filter: { state: "open" }, tags: "[\"a\",\"b\"]" });
    expect(fromList.ok).toBe(true);
    if (fromList.ok) expect(fromList.args.tags).toEqual(["a", "b"]);
  });

  test("does not accept wrong calls, keeps accepted values, never adds or drops keys", () => {
    const rejected = prepareArguments(def(schema), { count: "nope" });
    expect(rejected.ok).toBe(false);
    const extra = prepareArguments(def(schema), { count: "2", extra: "x" });
    expect(extra.ok).toBe(false);
    const missing = prepareArguments(def(schema), {});
    expect(missing.ok).toBe(false);
    const text = prepareArguments(def({ type: "object", properties: { name: { type: "string" } } }), { name: "5" });
    expect(text.ok).toBe(true);
    if (text.ok) expect(text.args.name).toBe("5");
    const already = prepareArguments(def({ type: "object", properties: { value: { type: ["number", "string"] } } }), { value: "5" });
    expect(already.ok).toBe(true);
    if (already.ok) expect(already.args.value).toBe("5");
  });

  test("wrong args get a plain message with schema cut at the limit", () => {
    const long = { ...schema, description: "x".repeat(MAX_ERROR_SCHEMA_CHARS * 2) };
    const out = prepareArguments(def(long), { count: "not a number" });
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.message).toContain("count");
      expect(out.message).toContain("…(input schema cut");
      expect(out.message.length).toBeLessThan(MAX_ERROR_SCHEMA_CHARS + 500);
    }
  });

  test("broken schema is reported plainly", () => {
    const out = prepareArguments(def({ type: "not-an-object-type" }), {});
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.message).toContain("cannot be used");
  });

  test("self-nested anyOf schema returns quickly instead of walking the schema", () => {
    const looped = def({
      type: "object",
      $defs: { a: { anyOf: [{ $ref: "#/$defs/a" }, { $ref: "#/$defs/a" }] } },
      properties: { x: { $ref: "#/$defs/a" } },
    });
    const started = performance.now();
    const out = prepareArguments(looped, { x: "1" });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(out.ok).toBe(false);
  });

  test("corrects 60 string numbers in a list within the round limit", () => {
    const listDef = def({
      type: "object",
      properties: { nums: { type: "array", items: { type: "integer" } } },
      required: ["nums"],
    });
    const nums = Array.from({ length: 60 }, (_, i) => String(i));
    const out = prepareArguments(listDef, { nums });
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.args).toEqual({ nums: Array.from({ length: 60 }, (_, i) => i) });
  });

  test("anyOf of string and number keeps a numeric-looking string as a string", () => {
    const anyOfDef = def({
      type: "object",
      properties: { value: { anyOf: [{ type: "string" }, { type: "number" }] } },
    });
    const out = prepareArguments(anyOfDef, { value: "5" });
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.args.value).toBe("5");
  });

  test("never silently changes numeric values when coercing text", () => {
    const intDef = def({ type: "object", properties: { accountId: { type: "integer" } }, required: ["accountId"] });
    const numDef = def({ type: "object", properties: { amount: { type: "number" } }, required: ["amount"] });
    expect(prepareArguments(intDef, { accountId: "9007199254740993" }).ok).toBe(false);
    expect(prepareArguments(intDef, { accountId: "9007199254740992" }).ok).toBe(false);
    expect(prepareArguments(intDef, { accountId: "1.5" }).ok).toBe(false);
    const safe = prepareArguments(intDef, { accountId: "9007199254740991" });
    expect(safe.ok).toBe(true);
    if (safe.ok) expect(safe.args).toEqual({ accountId: 9007199254740991 });
    const fromExponent = prepareArguments(intDef, { accountId: "1e3" });
    expect(fromExponent.ok).toBe(true);
    if (fromExponent.ok) expect(fromExponent.args).toEqual({ accountId: 1000 });

    expect(prepareArguments(numDef, { amount: "1e-400" }).ok).toBe(false);
    expect(prepareArguments(numDef, { amount: "1e400" }).ok).toBe(false);
    expect(prepareArguments(numDef, { amount: "1.0000000000000001" }).ok).toBe(false);
    expect(prepareArguments(numDef, { amount: "9007199254740993" }).ok).toBe(false);
    const kept = [
      ["1.0", 1],
      ["1.00e2", 100],
      ["0", 0],
      ["-0", 0],
      ["0.30000000000000004", 0.30000000000000004],
      ["1e-7", 1e-7],
      ["5e-324", 5e-324],
    ] as const;
    for (const [text, expected] of kept) {
      const out = prepareArguments(numDef, { amount: text });
      expect(out.ok).toBe(true);
      if (out.ok) expect(out.args).toEqual({ amount: expected });
    }
  });

  test("never wraps an empty string or null into a list", () => {
    const arrDef = def({ type: "object", properties: { targets: { type: "array", items: { type: "string" } } }, required: ["targets"] });
    expect(prepareArguments(arrDef, { targets: "" }).ok).toBe(false);
    expect(prepareArguments(arrDef, { targets: "   " }).ok).toBe(false);
    expect(prepareArguments(arrDef, { targets: null }).ok).toBe(false);
    const one = prepareArguments(arrDef, { targets: "bug" });
    expect(one.ok).toBe(true);
    if (one.ok) expect(one.args).toEqual({ targets: ["bug"] });
    const empty = prepareArguments(arrDef, { targets: [] });
    expect(empty.ok).toBe(true);
    if (empty.ok) expect(empty.args).toEqual({ targets: [] });
  });

  test("special keys do not pollute prototypes", () => {
    const args = JSON.parse("{\"count\":\"2\",\"__proto__\":{\"polluted\":true}}") as Record<string, unknown>;
    const out = prepareArguments(def({ type: "object", properties: { count: { type: "integer" } }, required: ["count"] }), args);
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(Object.hasOwn(out.args, "__proto__")).toBe(true);
      expect(out.args.count).toBe(2);
    }
    const schemaProto = prepareArguments(def({ type: "object", properties: { count: { type: "integer" } }, required: ["__proto__"] }), { count: 1 });
    expect(schemaProto.ok).toBe(false);
  });
});
