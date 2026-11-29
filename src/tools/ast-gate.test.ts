import { describe, expect, test } from "bun:test";
import { astBreaksSyntax, countErrorNodes, grammarForPath, loadLanguage } from "./ast-gate.ts";

describe("ast-gate", () => {
  test("maps extensions to embedded grammars", () => {
    expect(grammarForPath("a.ts")).toBe("tree-sitter-typescript.wasm");
    expect(grammarForPath("a.py")).toBe("tree-sitter-python.wasm");
    expect(grammarForPath("a.unknown")).toBeNull();
  });
  test("counts errors in TypeScript", async () => {
    const loaded = await loadLanguage("a.ts");
    expect(loaded).not.toBeNull();
    expect(countErrorNodes("const x: number = 1;", loaded!.language)).toBe(0);
    expect(countErrorNodes("const x: number = ;", loaded!.language)).toBeGreaterThan(0);
  });
  test("counts errors in Python", async () => {
    const loaded = await loadLanguage("a.py");
    expect(loaded).not.toBeNull();
    expect(countErrorNodes("x = 1\n", loaded!.language)).toBe(0);
    expect(countErrorNodes("def f(:\n", loaded!.language)).toBeGreaterThan(0);
  });
  test("astBreaksSyntax flags syntax-breaking edits", async () => {
    expect(await astBreaksSyntax("a.ts", "const x = 1;", "const x = ;")).toMatch(/break the syntax/);
    expect(await astBreaksSyntax("a.ts", "const x = 1;", "const x = 2;")).toBeNull();
    expect(await astBreaksSyntax("a.unknown", "(", "(")).toBeNull();
  });
});
