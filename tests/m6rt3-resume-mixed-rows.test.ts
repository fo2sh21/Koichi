import { expect, test } from "bun:test";
import { jobTag, planShard, resumeDone } from "../evals/context/replay-shard.ts";

test("a job with both a result row and an error row stays done", () => {
  const out =
    [
      JSON.stringify({ tag: "runA-fold-0", error: "fork failed: prompt not started" }),
      JSON.stringify({ tag: "runA-fold-0", status: "succeeded", success: true }),
      JSON.stringify({ tag: "runB-fold-0", status: "succeeded", success: true }),
    ].join("\n") + "\n";
  const done = resumeDone(out);
  expect(done.has("runB-fold-0")).toBe(true);
  expect(done.has("runA-fold-0")).toBe(true);
  const jobs = planShard({ turnRunIds: ["runA", "runB"], arms: ["fold"], reps: 1, shard: 0, of: 1, done });
  expect(jobs.map(jobTag)).not.toContain("runA-fold-0");
});
