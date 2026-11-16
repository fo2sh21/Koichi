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
  test("flags other token shapes", () => {
    const j = (...a: string[]) => a.join("");
    expect(run({ "a.ts": j("ghp_", "A".repeat(24)) })[0]).toContain("secret");
    expect(run({ "a.ts": j("AKIA", "A".repeat(16)) })[0]).toContain("secret");
    expect(run({ "a.ts": j("xoxb-", "1234567890-abc") })[0]).toContain("secret");
    expect(run({ "a.ts": j("-----BEGIN RSA PRIVATE", " KEY-----") })[0]).toContain("secret");
    expect(run({ "a.ts": "sk-proj_abcd-efgh12" })[0]).toContain("secret");
  });
  test("sk- needs a word boundary", () => {
    expect(run({ "a.ts": "ask-then-write ask-1234567890" })).toEqual([]);
  });
  test("scans more text extensions", () => {
    for (const f of ["a.tsx", "a.jsx", "a.mjs", "a.cjs", "a.sh", "a.ps1", "a.cmd", "a.bat"]) {
      expect(run({ [f]: "see /home/someone/x" })[0]).toContain("machine-local");
    }
  });
  test("flags project checkout paths", () => {
    expect(run({ "a.md": String.raw`D:\local-model-agent\harness\x` })[0]).toContain("machine-local");
    expect(run({ "a.md": String.raw`D:\work\local-model-agent\release` })[0]).toContain("machine-local");
  });
});
