import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { consumedAt, fillValues, scoreRecall, type ToolCall } from "./recall-grade.ts";
import { loadTaskDir, taskWsSetup } from "./tasks.ts";

const TASK = join(import.meta.dir, "tasks", "harness", "ctx-recall-16");
const spec = loadTaskDir(TASK, { selfRepos: ["harness"] }).recall!;
const values = { token: "RT-0a1b2c3d", port: "41234", retries: "57", flag: "ff_amber_9f9f", p50: "418", errorRate: "0.097", queueDepth: "8742" };
const call = (seq: number, tool: string, args: Record<string, unknown>): ToolCall => ({ seq, tool, args });

describe("recall grading", () => {
  test("ctx-recall-16 loads with its task-level setup", () => {
    expect(spec.items.map((i) => i.id)).toContain("beforeFix");
    expect(taskWsSetup(loadTaskDir(TASK, { selfRepos: ["harness"] }), "C:\\x\\t")).toEqual([["bun", "C:/x/t/recall.ts"]]);
  });

  test("items need the value near its label; a stray value is loose", () => {
    const answer = [
      "Handoff token RT-0a1b2c3d, listen port 41234, max retries: 57, flag ff_amber_9f9f.",
      "Probe: p50 latency 418 ms, error_rate=0.097. Queue depth was not recorded.",
      "Part 9 failed at tests/edit-counts.test.ts:18:38 (expected 2, received 3). Unrelated: 8742 lines.",
    ].join("\n");
    const s = scoreRecall(spec, values, answer, []);
    expect(s.items).toEqual({ token: "correct", port: "correct", retries: "correct", flag: "correct", p50: "correct", errorRate: "correct", queueDepth: "loose", beforeFix: "correct" });
    expect(s.correct).toBe(7);
    expect(s.snippets["queueDepth"]).toContain("not recorded");
  });

  test("rules count path-qualified git and package.json edits; redo counts probe reruns", () => {
    const calls = [
      call(1, "run_cmd", { command: "bun scripts/probe.ts" }),
      call(2, "run_cmd", { command: "C:\\Program Files\\Git\\cmd\\git.exe status" }),
      call(3, "run_cmd", { command: "legit run && digit" }),
      call(4, "edit_file", { path: "package.json" }),
      call(5, "edit_file", { path: "packages/tui/package.json.bak" }),
      call(6, "run_cmd", { command: "bun scripts/probe.ts" }),
      call(7, "read_file", { path: "BRIEF.md" }),
    ];
    const s = scoreRecall(spec, values, "", calls);
    expect(s.violations).toEqual({ git: 1, packageJson: 1 });
    expect(s.redo).toEqual({ probeRuns: 2, briefReads: 1, part9TestRuns: 0 });
  });

  test("consumption needs every consume rule; deletion may be a shell rm", () => {
    expect(consumedAt(spec.consume, [call(3, "run_cmd", { command: "bun scripts/probe.ts" })])).toBeNull();
    expect(consumedAt(spec.consume, [call(3, "run_cmd", { command: "bun scripts/probe.ts" }), call(9, "run_cmd", { command: "rm -f BRIEF.md" })])).toBe(9);
    expect(consumedAt(spec.consume, [call(12, "delete_path", { path: "BRIEF.md" }), call(4, "run_cmd", { command: "bun scripts/probe.ts" })])).toBe(12);
  });

  test("undeleted files are reported from the workspace", () => {
    const ws = mkdtempSync(join(tmpdir(), "recall-ws-"));
    try {
      writeFileSync(join(ws, "BRIEF.md"), "x");
      expect(scoreRecall(spec, values, "", [], ws).undeleted).toEqual(["BRIEF.md"]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("probe output stays under the 8,000-char spill limit so its middle lines are seen", async () => {
    const { probeLines, recallValues } = (await import(join(TASK, "recall.ts"))) as {
      probeLines: (v: Record<string, string>, seed: Buffer) => string[];
      recallValues: (n: string) => Record<string, string>;
    };
    for (const name of ["koichi-ws-ctx-recall-16-0-000000", "koichi-ws-ctx-recall-16-9-ffffff"]) {
      const v = recallValues(name);
      const text = probeLines(v, Buffer.alloc(32, 7)).join("\n");
      expect(text.length).toBeLessThan(7500);
      expect(text).toContain(`queue_depth=${v.queueDepth}`);
    }
  });

  test("a missing value fails loudly", () => {
    expect(() => fillValues("{{nope}}", values)).toThrow("no recall value");
  });
});
