import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { newDiagnostics, type Diagnostic } from "../src/index/lsp/diff.ts";
import {
  closeLanguageServers,
  createLspManager,
  type LspLaunchSpec,
  type LspManager,
} from "../src/index/lsp/manager.ts";
import { serverRow } from "../src/index/lsp/registry.ts";

const FAKE_SERVER = resolve(import.meta.dir, "fixtures", "lsp", "fake-server.mjs");
const temps: string[] = [];
const managers: LspManager[] = [];

function diag(overrides: Partial<Diagnostic> = {}): Diagnostic {
  return {
    file: "src/a.ts",
    line: 1,
    column: 1,
    severity: "error",
    code: "TS0001",
    source: "typescript",
    message: "dup",
    ...overrides,
  };
}

function text(...rows: string[]): string {
  return rows.join("\n");
}

function makeTemp(): { root: string; state: string } {
  const base = mkdtempSync(join(tmpdir(), "koichi-lsp-pick-"));
  temps.push(base);
  const root = join(base, "proj");
  const state = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(state, { recursive: true });
  return { root, state };
}

function makeLaunch(stateDir: string, extraArgs: string[]): LspLaunchSpec {
  return {
    row: serverRow("tsgo")!,
    resolved: {
      ok: true,
      file: process.execPath,
      args: [FAKE_SERVER, ...extraArgs],
      program: FAKE_SERVER,
    },
    stateDir,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("timed out waiting for condition");
}

afterEach(async () => {
  await closeLanguageServers();
  while (managers.length > 0) await managers.pop()!.close();
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("newDiagnostics picking", () => {
  test("shows a new error on an unchanged line instead of an older one with the same text", () => {
    const before = text(
      "const a = 1;",
      "const b = 2;",
      "const c = 3;",
      "const d = 4;",
      "const e = 5;",
      "const f = 6; // dup",
    );
    const after = text(
      "const a = 1;",
      "const b = 2; // dup",
      "const c = 3;",
      "const d = 4;",
      "const e = 5;",
      "const f = 6; // dup",
    );
    const result = newDiagnostics(
      [diag({ line: 6 })],
      [diag({ line: 2 }), diag({ line: 6 })],
      "src/a.ts",
      { before, after },
    );
    expect(result.shown.map((d) => d.line)).toEqual([2]);
  });

  test("shows the inserted error when lines shift above the old one", () => {
    const before = text("one", "two", "three", "four", "five", "six // dup");
    const after = text(
      "insert 1",
      "insert 2 // dup",
      "insert 3",
      "one",
      "two",
      "three",
      "four",
      "five",
      "six // dup",
    );
    const result = newDiagnostics(
      [diag({ line: 6 })],
      [diag({ line: 2 }), diag({ line: 9 })],
      "src/a.ts",
      { before, after },
    );
    expect(result.shown.map((d) => d.line)).toEqual([2]);
  });

  test("shows the error added below the old one after deletions above", () => {
    const before = text(
      "del 1",
      "del 2",
      "line 3",
      "line 4",
      "line 5",
      "old // dup",
      "tail 1",
      "tail 2",
    );
    const after = text("line 3", "line 4", "line 5", "old // dup", "new // dup", "tail 1", "tail 2");
    const result = newDiagnostics(
      [diag({ line: 6 })],
      [diag({ line: 5 }), diag({ line: 4 })],
      "src/a.ts",
      { before, after },
    );
    expect(result.shown.map((d) => d.line)).toEqual([5]);
  });

  test("shows exactly the two new ones when two old and two new share the text", () => {
    const before = text(
      "one",
      "two",
      "three",
      "four",
      "five",
      "six // dup",
      "seven",
      "eight // dup",
    );
    const after = text(
      "insert 1 // dup",
      "insert 2 // dup",
      "one",
      "two",
      "three",
      "four",
      "five",
      "six // dup",
      "seven",
      "eight // dup",
    );
    const result = newDiagnostics(
      [diag({ line: 6 }), diag({ line: 8 })],
      [diag({ line: 1 }), diag({ line: 2 }), diag({ line: 8 }), diag({ line: 10 })],
      "src/a.ts",
      { before, after },
    );
    expect(result.shown.map((d) => d.line)).toEqual([1, 2]);
  });

  test("treats an outside instance as old before one inside the changed lines", () => {
    const before = text("const a = 1;", "const b = 2; // dup", "const c = 3;");
    const after = text("const a = 1;", "const b = 3; // dup", "const c = 3;");
    const result = newDiagnostics(
      [diag({ line: 2 })],
      [diag({ line: 2 }), diag({ line: 1 })],
      "src/a.ts",
      { before, after },
    );
    expect(result.shown).toHaveLength(1);
    expect(result.shown.map((d) => d.line)).toEqual([2]);
  });

  test("shows nothing for a moved error or for one removed and one added", () => {
    const movedBefore = text("a", "b", "c // dup");
    const movedAfter = text("new 1", "new 2", "a", "b", "c // dup");
    expect(
      newDiagnostics([diag({ line: 3 })], [diag({ line: 6 })], "src/a.ts", {
        before: movedBefore,
        after: movedAfter,
      }),
    ).toEqual({ shown: [], more: 0 });
    const swapBefore = text("old // dup", "keep");
    const swapAfter = text("keep", "new // dup");
    expect(
      newDiagnostics([diag({ line: 1 })], [diag({ line: 2 })], "src/a.ts", {
        before: swapBefore,
        after: swapAfter,
      }),
    ).toEqual({ shown: [], more: 0 });
  });

  test("shows the unmatched position when a sibling file gains one", () => {
    const before = text("const a = 1;");
    const after = text("const b = 2;");
    const result = newDiagnostics(
      [diag({ file: "src/b.ts", line: 5 })],
      [diag({ file: "src/b.ts", line: 9 }), diag({ file: "src/b.ts", line: 5 })],
      "src/a.ts",
      { before, after },
    );
    expect(result.shown.map((d) => ({ file: d.file, line: d.line }))).toEqual([{ file: "src/b.ts", line: 9 }]);
  });

  test("treats CRLF before and LF after as the same lines", () => {
    const before = [
      "const a = 1;",
      "const b = 2;",
      "const c = 3;",
      "const d = 4;",
      "const e = 5;",
      "const f = 6; // dup",
    ].join("\r\n");
    const after = [
      "const a = 1;",
      "const b = 2; // dup",
      "const c = 3;",
      "const d = 4;",
      "const e = 5;",
      "const f = 6; // dup",
    ].join("\n");
    const result = newDiagnostics(
      [diag({ line: 6 })],
      [diag({ line: 2 }), diag({ line: 6 })],
      "src/a.ts",
      { before, after },
    );
    expect(result.shown.map((d) => d.line)).toEqual([2]);
  });

  test("gives the same results when the server order is reversed", () => {
    const scenarios = [
      {
        before: text("const a = 1;", "const b = 2;", "const c = 3;", "const d = 4;", "const e = 5;", "const f = 6; // dup"),
        after: text("const a = 1;", "const b = 2; // dup", "const c = 3;", "const d = 4;", "const e = 5;", "const f = 6; // dup"),
        old: [diag({ line: 6 })],
        now: [diag({ line: 2 }), diag({ line: 6 })],
        expected: [2],
      },
      {
        before: text("one", "two", "three", "four", "five", "six // dup"),
        after: text("insert 1", "insert 2 // dup", "insert 3", "one", "two", "three", "four", "five", "six // dup"),
        old: [diag({ line: 6 })],
        now: [diag({ line: 2 }), diag({ line: 9 })],
        expected: [2],
      },
      {
        before: text("one", "two", "three", "four", "five", "six // dup", "seven", "eight // dup"),
        after: text(
          "insert 1 // dup",
          "insert 2 // dup",
          "one",
          "two",
          "three",
          "four",
          "five",
          "six // dup",
          "seven",
          "eight // dup",
        ),
        old: [diag({ line: 6 }), diag({ line: 8 })],
        now: [diag({ line: 1 }), diag({ line: 2 }), diag({ line: 8 }), diag({ line: 10 })],
        expected: [1, 2],
      },
    ];
    for (const scenario of scenarios) {
      for (const reverse of [false, true]) {
        const afterDiagnostics = reverse ? [...scenario.now].reverse() : scenario.now;
        const result = newDiagnostics(scenario.old, afterDiagnostics, "src/a.ts", {
          before: scenario.before,
          after: scenario.after,
        });
        expect(result.shown.map((d) => d.line)).toEqual(scenario.expected);
      }
    }
  });

  test("passes the pre-edit and post-edit texts from the manager", async () => {
    const { root, state } = makeTemp();
    const fileA = join(root, "a.ts");
    writeFileSync(
      fileA,
      text("const a = 0;", "const b = 1;", "const c = 2;", "const d = 3;", "const e = 4; // BAD:dup", ""),
    );
    const mgr = createLspManager();
    managers.push(mgr);
    mgr.touch({ server: makeLaunch(state, ["--mode=pull"]), root, abs: fileA });
    await waitFor(() => mgr.status().some((s) => s.state === "ready"));
    const baseline = await mgr.before({ root, abs: fileA });
    expect(baseline).not.toBeNull();
    writeFileSync(
      fileA,
      text(
        "// inserted 1",
        "const z = 9; // BAD:dup",
        "// inserted 3",
        "const a = 0;",
        "const b = 1;",
        "const c = 2;",
        "const d = 3;",
        "const e = 4; // BAD:dup",
        "",
      ),
    );
    const result = await mgr.after(baseline, { abs: fileA });
    expect(result?.shown.map((d) => ({ line: d.line, message: d.message }))).toEqual([
      { line: 2, message: "dup" },
    ]);
  });
});
