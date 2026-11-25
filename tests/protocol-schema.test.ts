import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { protocolSchemaJson } from "../src/protocol/schema.ts";

describe("protocol schema drift", () => {
  test("regenerating in memory equals the committed file", () => {
    const committed = readFileSync(join(import.meta.dir, "..", "protocol", "schema.json"), "utf8").replace(/\r\n/g, "\n");
    expect(protocolSchemaJson()).toBe(committed);
  });
  test("regeneration is deterministic", () => {
    expect(protocolSchemaJson()).toBe(protocolSchemaJson());
  });
});
