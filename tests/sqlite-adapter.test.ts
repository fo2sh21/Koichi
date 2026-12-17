import { describe, test, expect } from "bun:test";
import { SQLITE_RUNTIME } from "../src/core/sqlite.ts";
import { SQLITE_CONTRACT } from "./golden/sqlite-contract.ts";

describe("SqlDb contract (Bun backend)", () => {
  test("runs on the bun:sqlite backend", () => expect(SQLITE_RUNTIME).toBe("bun"));
  for (const c of SQLITE_CONTRACT) test(c.name, () => c.run((a, e) => expect(a).toEqual(e)));
});

describe("SQLite boundary", () => {
  test("only src/core/sqlite.ts imports bun:sqlite or node:sqlite, and src uses no Bun.* API", () => {
    const { readdirSync, readFileSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith(".ts") ? [join(d, e.name)] : []));
    const offenders: string[] = [];
    for (const f of walk(join(import.meta.dir, "..", "src"))) {
      if (f.endsWith(join("core", "sqlite.ts"))) continue;
      const code = readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      if (/["'](bun|node):sqlite["']/.test(code) || /\bBun\.[a-zA-Z]/.test(code)) offenders.push(f);
    }
    expect(offenders).toEqual([]);
  }, 20000);
});
