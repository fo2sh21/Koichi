import { expect, test } from "bun:test";
import { doneTags, jobTag, planShard, resumeDone } from "../evals/context/replay-shard.ts";

test("resume retries error-only rows instead of counting them done", () => {
  const out =
    [
      JSON.stringify({ tag: "runA-fold-0", status: "succeeded", success: true }),
      JSON.stringify({ tag: "runB-carry-0", error: "fork failed: prompt not started" }),
    ].join("\n") + "\n";
  expect(doneTags(out).has("runB-carry-0")).toBe(true);
  const done = resumeDone(out);
  expect(done.has("runA-fold-0")).toBe(true);
  expect(done.has("runB-carry-0")).toBe(false);
  const jobs = planShard({ turnRunIds: ["runA", "runB"], arms: ["fold", "carry"], reps: 1, shard: 0, of: 1, done });
  expect(jobs.map(jobTag)).toContain("runB-carry-0");
  expect(jobs.map(jobTag)).not.toContain("runA-fold-0");
});

test("resume keeps result rows with success false as done", () => {
  const out = JSON.stringify({ tag: "runA-fold-0", status: "succeeded", success: false }) + "\n";
  expect(resumeDone(out).has("runA-fold-0")).toBe(true);
});
