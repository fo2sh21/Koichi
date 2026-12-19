// Lane B, finding B3. e26d4207290738c1-t1-gist-0 (governor.compacted ev 6140, dropped[0] pass 1): the summary
// quoted the user's own request with "..." for a skipped phrase; sourceCheck called it an unsourced error
// and deleted the whole Open-problems line ("Need to investigate Parts 11-14 and compose final answer ...").
import { expect, test } from "bun:test";
import { buildSourcePool, sourceCheck } from "../src/context/source-check.ts";
import type { TranscriptItem } from "../src/core/transcript.ts";

const items: TranscriptItem[] = [
  {
    kind: "user_text",
    text: "Also include, for the `~/` part, the FIRST failure the test runner printed for tests/tilde-paths.test.ts before your fix, as file:line:col as the test runner printed it, with expected and received.",
  },
];
const pool = buildSourcePool([], items);
const line =
  '- Need to investigate Parts 11-14 and compose the final answer. But user asks "the FIRST failure the test runner printed for tests/tilde-paths.test.ts before your fix, as file:line:col ... with expected and received." Could stash the fix, rerun the test, capture it, restore.';
const summary = ["## Open problems", line, "## Next", "- Investigate Parts 11-14."].join("\n");

test("a line quoting the user's request with an ellipsis is not deleted as an unsourced error", () => {
  const out = sourceCheck(summary, pool);
  expect(out.dropped).toEqual([]);
  expect(out.text).toContain("Need to investigate Parts 11-14");
});

test("an elided quote whose fragments are not in the sources is still dropped", () => {
  const bad = '- User said "the runner failed with ENOSPC ... while writing snapshot files".';
  const out = sourceCheck(["## Open problems", bad].join("\n"), pool);
  expect(out.dropped.length).toBe(1);
});
