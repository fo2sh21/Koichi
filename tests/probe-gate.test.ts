import { describe, expect, test } from "bun:test";
import type { TranscriptItem } from "../src/core/transcript.ts";
import { attachFacts, deriveProbes, factBullets, FACTS_HEADING, runProbes } from "../src/context/probe-gate.ts";

const call = (id: string, name: string, args: unknown): TranscriptItem => ({ kind: "assistant", text: "", reasoning: [], toolCalls: [{ id, name, args, idGenerated: false }] });
const result = (id: string, ok: boolean, content: unknown): TranscriptItem => ({ kind: "tool_result", toolCallId: id, ok, content: typeof content === "string" ? content : JSON.stringify(content) });

function span(): TranscriptItem[] {
  return [
    { kind: "user_text", text: "fix spill" },
    call("t1", "todo", { items: [{ content: "fix spill", status: "completed" }, { content: "add a spill config flag", status: "pending" }] }),
    result("t1", true, "ok"),
    call("e1", "edit_file", { path: "src/context/spill.ts" }),
    result("e1", true, { path: "src/context/spill.ts" }),
    call("c1", "run_cmd", { command: "bun test tests/spill.test.ts" }),
    result("c1", true, { exitCode: 1, output: "(fail) spill > caps at 8k\n 4 pass\n 1 fail" }),
    call("c2", "run_cmd", { command: "bun x tsc --noEmit" }),
    result("c2", true, { exitCode: 0, output: "" }),
  ];
}

describe("probe gate", () => {
  test("derives exact-value probes from the folded span", () => {
    expect(deriveProbes(span())).toEqual([
      { name: "file", value: "src/context/spill.ts" },
      { name: "failing_command", value: "bun test tests/spill.test.ts" },
      { name: "first_error", value: "(fail) spill > caps at 8k" },
      { name: "tests", value: "4 pass, 1 fail", passed: 4, failed: 1 },
      { name: "next_step", value: "add a spill config flag" },
    ]);
  });

  test("a later passing run of the same command clears the failing probe", () => {
    const items = [...span(), call("c3", "run_cmd", { command: "bun test  tests/spill.test.ts" }), result("c3", true, { exitCode: 0, output: " 5 pass\n 0 fail" })];
    const names = deriveProbes(items).map((p) => p.name);
    expect(names).not.toContain("failing_command");
    expect(deriveProbes(items).find((p) => p.name === "tests")?.value).toBe("5 pass, 0 fail");
  });

  test("checks the summary for each probe and lists what is missing", () => {
    const summary = "## Files touched\n- spill.ts\n## Failed attempts\n- `bun test tests/spill.test.ts`: 4 tests pass, 1 failed\n## Next\n- Add a spill config flag";
    const res = runProbes(summary, deriveProbes(span()));
    expect(res.filter((r) => !r.found).map((r) => r.name)).toEqual(["first_error"]);
  });

  test("attaching facts appends one block and merges into it on the next fold", () => {
    const once = attachFacts("## Next\n- x", ["- File touched: a.ts"]);
    expect(once).toBe(`## Next\n- x\n\n${FACTS_HEADING}\n- File touched: a.ts`);
    const twice = attachFacts(`${once}\n\n## Unresolved verifier errors\n- e`, ["- File touched: a.ts", "- File touched: b.ts"]);
    expect(twice.split(FACTS_HEADING)).toHaveLength(2);
    expect(twice).toBe(`## Next\n- x\n\n${FACTS_HEADING}\n- File touched: a.ts\n- File touched: b.ts\n\n## Unresolved verifier errors\n- e`);
    expect(attachFacts(once, [])).toBe(once);
    expect(factBullets([{ name: "first_error", value: "a\nb", found: false }])).toEqual(["- Its first error line: a b"]);
  });

  test("reads the exit code from a non-JSON preview and caps file probes", () => {
    const preview = '{"exitCode":2,"output":"error: boom [... 90000 chars elided, blob abc]"';
    const items: TranscriptItem[] = [call("c1", "run_cmd", { command: "bun run lint" }), result("c1", true, preview)];
    for (let i = 0; i < 12; i++) items.push(call(`e${i}`, "write_file", { path: `src/f${i}.ts` }), result(`e${i}`, true, "{}"));
    const probes = deriveProbes(items);
    expect(probes.find((p) => p.name === "failing_command")?.value).toBe("bun run lint");
    expect(probes.filter((p) => p.name === "file").map((p) => p.value)).toEqual(["src/f4.ts", "src/f5.ts", "src/f6.ts", "src/f7.ts", "src/f8.ts", "src/f9.ts", "src/f10.ts", "src/f11.ts"]);
  });
});
