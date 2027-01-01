import { describe, expect, test } from "bun:test";
import { newDiagnostics, parseDiagnostic, type Diagnostic } from "../src/index/lsp/diff.ts";

function diag(overrides: Partial<Diagnostic> = {}): Diagnostic {
  return {
    file: "src/a.ts",
    line: 1,
    column: 1,
    severity: "error",
    code: "TS0001",
    source: "typescript",
    message: "bad thing",
    ...overrides,
  };
}

describe("parseDiagnostic", () => {
  test("accepts error and warning diagnostics and converts positions to 1-based", () => {
    const parsed = parseDiagnostic(
      {
        range: { start: { line: 9, character: 4 }, end: { line: 9, character: 10 } },
        severity: 1,
        code: "TS2322",
        source: "typescript",
        message: "Type 'string' is not assignable",
      },
      "src\\a.ts",
    );
    expect(parsed).toEqual({
      file: "src/a.ts",
      line: 10,
      column: 5,
      severity: "error",
      code: "TS2322",
      source: "typescript",
      message: "Type 'string' is not assignable",
    });
    const warning = parseDiagnostic(
      { range: { start: { line: 0, character: 0 } }, severity: 2, code: 42, message: "watch out" },
      "b.py",
    );
    expect(warning).toEqual({ file: "b.py", line: 1, column: 1, severity: "warning", code: "42", message: "watch out" });
  });

  test("drops information and hint levels and rejects malformed input", () => {
    const base = { range: { start: { line: 0, character: 0 } }, message: "x" };
    expect(parseDiagnostic({ ...base, severity: 3 }, "a.ts")).toBeNull();
    expect(parseDiagnostic({ ...base, severity: 4 }, "a.ts")).toBeNull();
    expect(parseDiagnostic(null, "a.ts")).toBeNull();
    expect(parseDiagnostic("text", "a.ts")).toBeNull();
    expect(parseDiagnostic([], "a.ts")).toBeNull();
    expect(parseDiagnostic({ ...base, severity: 1 }, "")).toBeNull();
    expect(parseDiagnostic({ severity: 1, message: "x" }, "a.ts")).toBeNull();
    expect(parseDiagnostic({ range: { start: { line: -1, character: 0 } }, severity: 1, message: "x" }, "a.ts")).toBeNull();
    expect(parseDiagnostic({ range: { start: { line: 0, character: 1.5 } }, severity: 1, message: "x" }, "a.ts")).toBeNull();
    expect(parseDiagnostic({ ...base, severity: 1, message: 5 }, "a.ts")).toBeNull();
    expect(parseDiagnostic({ ...base, severity: 1, message: "x", code: { value: "X" } }, "a.ts")).toBeNull();
    expect(parseDiagnostic({ ...base, severity: 1, message: "x", source: 3 }, "a.ts")).toBeNull();
  });
});

describe("newDiagnostics", () => {
  test("an existing error at line 50 that shifts after an insert at line 10 is not shown", () => {
    const before = [diag({ line: 50, message: "Type 'string' is not assignable" })];
    const after = [diag({ line: 60, message: "Type 'string' is not assignable" })];
    const result = newDiagnostics(before, after, "src/a.ts");
    expect(result).toEqual({ shown: [], more: 0 });
  });

  test("counts as a multiset: two before and three after shows one", () => {
    const before = [diag({ line: 1 }), diag({ line: 2 })];
    const after = [diag({ line: 1 }), diag({ line: 2 }), diag({ line: 3 })];
    const result = newDiagnostics(before, after, "src/a.ts");
    expect(result.shown).toHaveLength(1);
    expect(result.more).toBe(0);
    expect(result.shown[0]!.line).toBe(3);
  });

  test("severity, code, source and message are part of the compared key", () => {
    const base = diag();
    expect(newDiagnostics([base], [{ ...base, severity: "warning" }], "src/a.ts").shown).toHaveLength(1);
    expect(newDiagnostics([base], [{ ...base, code: "TS9999" }], "src/a.ts").shown).toHaveLength(1);
    expect(newDiagnostics([base], [{ ...base, source: "eslint" }], "src/a.ts").shown).toHaveLength(1);
    expect(newDiagnostics([base], [{ ...base, message: "other" }], "src/a.ts").shown).toHaveLength(1);
    expect(newDiagnostics([diag({ code: undefined })], [diag({ code: "TS1" })], "src/a.ts").shown).toHaveLength(1);
    expect(newDiagnostics([base], [{ ...base, line: 99, column: 7 }], "src/a.ts").shown).toHaveLength(0);
  });

  test("orders errors first, then the edited file, then line", () => {
    const newOnes = [
      diag({ file: "src/other.ts", line: 1, severity: "warning", message: "w-other" }),
      diag({ file: "src/a.ts", line: 10, severity: "error", message: "e-edited-10" }),
      diag({ file: "src/a.ts", line: 2, severity: "error", message: "e-edited-2" }),
      diag({ file: "src/other.ts", line: 1, severity: "error", message: "e-other" }),
      diag({ file: "src/a.ts", line: 3, severity: "warning", message: "w-edited" }),
    ];
    const result = newDiagnostics([], newOnes, "src/a.ts");
    expect(result.shown.map((d) => d.message)).toEqual([
      "e-edited-2",
      "e-edited-10",
      "e-other",
      "w-edited",
      "w-other",
    ]);
  });

  test("shows at most 10 and reports the rest as more", () => {
    const many = Array.from({ length: 12 }, (_, i) => diag({ line: i + 1, message: `problem ${i}` }));
    const result = newDiagnostics([], many, "src/a.ts");
    expect(result.shown).toHaveLength(10);
    expect(result.more).toBe(2);
  });
});

