import { describe, test, expect } from "bun:test";
import { scan } from "../scripts/scan-clean.ts";

const run = (files: Record<string, string>) => scan(Object.keys(files), (rel) => files[rel] ?? null);

describe("scan-clean", () => {
  test("clean files pass", () => {
    expect(run({ "src/a.ts": "export const x = 1;\n" })).toEqual([]);
  });
  test("flags binaries, databases, lockb and env files", () => {
    const bad = run({ "m.gguf": "", "state.db": "", "bun.lockb": "", ".env": "" });
    expect(bad).toHaveLength(4);
  });
  test("flags secret-shaped values and user-home paths", () => {
    expect(run({ "a.ts": 'const k = "sk-abcdefgh12345";' })[0]).toContain("secret");
    expect(run({ "b.md": String.raw`see C:\Users\someone\x` })[0]).toContain("machine-local");
    expect(run({ "c.md": "see /home/someone/x" })[0]).toContain("machine-local");
  });
});
