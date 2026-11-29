import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { KOICHI_VERSION } from "./version.ts";

describe("KOICHI_VERSION", () => {
  test("matches package.json version", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8")) as {
      version: string;
    };
    expect(KOICHI_VERSION).toBe(pkg.version);
  });
});
