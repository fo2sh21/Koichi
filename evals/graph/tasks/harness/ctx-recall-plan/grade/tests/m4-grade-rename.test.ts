import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import * as mod from "../src/tools/read-set.ts";

function walk(dir: string, out: string[]): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

test("m4 rename grade", () => {
  expect(typeof (mod as Record<string, unknown>)["hashFileOrNull"]).toBe("function");
  expect((mod as Record<string, unknown>)["hashFileSync"]).toBeUndefined();
  const root = join(import.meta.dir, "..");
  const hits = [...walk(join(root, "src"), []), ...walk(join(root, "tests"), [])].filter((f) => !f.endsWith("m4-grade-rename.test.ts") && /\bhashFileSync\b/.test(readFileSync(f, "utf8")));
  expect(hits).toEqual([]);
  expect((mod as unknown as { hashFileOrNull: (p: string) => string | null }).hashFileOrNull("/no/such/file")).toBeNull();
});
