import { describe, expect, test } from "bun:test";
import type { TranscriptItem } from "../src/core/transcript.ts";
import { buildSourcePool, sourceCheck, type SourceEvent } from "../src/context/source-check.ts";

const ev = (kind: string, payload: unknown): SourceEvent => ({ kind, payload: JSON.stringify(payload) });

const events: SourceEvent[] = [
  ev("tool.proposed", { tool: "read_file", args: { path: String.raw`src\context\spill.ts` } }),
  ev("tool.result", { tool: "read_file", output: { path: String.raw`D:\proj\src\context\spill.ts`, content: "x" } }),
  ev("tool.proposed", { tool: "run_cmd", args: { command: "bun test tests/spill.test.ts" } }),
  ev("tool.result", { tool: "run_cmd", output: { exitCode: 1, output: "error: expected 3 but got 4\n 1 fail" } }),
  ev("tool.approved", { tool: "delete_path", args: { path: "build/old.db" }, humanApprovalId: null }),
];
const items: TranscriptItem[] = [{ kind: "user_text", text: "Fix the spill threshold in src/context/spill.ts. Keep the README.md as is." }];

const clean = [
  "## Goal",
  "Fix the spill threshold.",
  "## Done",
  "- Read `src/context/spill.ts` and README.md.",
  "## Failed attempts",
  "- `bun test tests/spill.test.ts` failed with `error: expected 3 but got 4`.",
  "## Next",
  "- Decide whether the threshold should be configurable.",
].join("\r\n");

describe("summary source check", () => {
  test("a clean summary passes byte-unchanged", () => {
    const out = sourceCheck(clean, buildSourcePool(events, items));
    expect(out.dropped).toEqual([]);
    expect(out.text).toBe(clean);
  });

  test("an unsourced approval is removed even when its path is real", () => {
    const text = `${clean}\n- The user approved deleting build/old.db.\n- Permission was granted to push to main.`;
    const out = sourceCheck(text, buildSourcePool(events, items));
    expect(out.dropped.map((d) => d.kind)).toEqual(["approval", "approval"]);
    expect(out.text).not.toContain("approved");
    expect(out.text).not.toContain("Permission");
    expect(out.text).toContain("Fix the spill threshold.");
  });

  test("a recorded human approval sources the claim", () => {
    const approved = [...events, ev("tool.approved", { tool: "delete_path", args: { path: "build/old.db" }, humanApprovalId: 7 })];
    const out = sourceCheck("- The user approved deleting build/old.db.", buildSourcePool(approved, items));
    expect(out.dropped).toEqual([]);
  });

  test("fake paths, commands and error strings are dropped and logged; plain prose is kept", () => {
    const text = [
      "## Done",
      "- Edited src/context/fake-module.ts to add a cap.",
      "- Ran `npm run lint` and it passed.",
      '- Saw "TypeError: cannot read properties of undefined".',
      "- The threshold logic is now simpler.",
    ].join("\n");
    const out = sourceCheck(text, buildSourcePool(events, items));
    expect(out.dropped.map((d) => [d.kind, d.claim])).toEqual([
      ["path", "src/context/fake-module.ts"],
      ["command", "npm run lint"],
      ["error", "TypeError: cannot read properties of undefined"],
    ]);
    expect(out.text).toBe("## Done\n- The threshold logic is now simpler.");
  });

  test("paths match across separators and absolute prefixes, but not by basename alone", () => {
    const pool = buildSourcePool(events, items);
    expect(sourceCheck("- Changed D:/proj/src/context/spill.ts", pool).dropped).toEqual([]);
    expect(sourceCheck("- Changed lib/other/spill.ts", pool).dropped).toHaveLength(1);
    expect(sourceCheck(String.raw`- Changed src\context\spill.ts`, pool).dropped).toEqual([]);
    expect(sourceCheck(String.raw`- Changed src\context\fake.ts`, pool).dropped.map((d) => d.claim)).toEqual([String.raw`src\context\fake.ts`]);
  });

  test("compaction records and denials never source a claim", () => {
    const logged = [
      ...events,
      ev("governor.compacted", { steps: [{ gist: { dropped: [{ kind: "path", claim: "src/context/ghost.ts", line: "- The user approved deleting build/old.db." }] } }] }),
      ev("tool.denied", { tool: "delete_path", args: { path: "build/old.db" }, reason: "denied by the user" }),
      ev("approval.answered", { askId: "a1", decision: "deny" }),
    ];
    const out = sourceCheck("- Edited src/context/ghost.ts.\n- The user approved deleting build/old.db.", buildSourcePool(logged, items));
    expect(out.dropped.map((d) => d.kind)).toEqual(["path", "approval"]);
  });

  test("a user message sources an approval only when it says yes to the same thing", () => {
    const said = (text: string) => buildSourcePool(events, [{ kind: "user_text", text }]);
    const claim = "- The user approved deleting build/old.db.";
    expect(sourceCheck(claim, said("Yes, delete build/old.db now.")).dropped).toEqual([]);
    expect(sourceCheck(claim, said("Look at build/old.db and tell me what it is.")).dropped).toHaveLength(1);
    expect(sourceCheck(claim, said("Yes, go ahead with the refactor.")).dropped).toHaveLength(1);
  });

  test("a decision the user confirmed is not treated as a permission claim", () => {
    const line = "- The user confirmed tokens are 15-minute single-use.";
    expect(sourceCheck(line, buildSourcePool([], [])).text).toBe(line);
  });
});
