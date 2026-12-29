import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { toolHabits } from "../scripts/tool-habits.ts";
import { reviewerRun, type Call } from "./reviewer-run-fixture.ts";

let f: ReturnType<typeof reviewerRun>;
beforeEach(() => { f = reviewerRun(); });
afterEach(() => f.close());

const read = (path: string): Call[] => [{ name: "read_file", args: { path } }];
const edit = (path: string, from: string, to: string): Call[] => [{ name: "edit_file", args: { path, old_string: from, new_string: to } }];

test("counts edits that are read back, command stops and failure streaks from the event log", async () => {
  writeFileSync(join(f.root, "a.txt"), "one\n");
  writeFileSync(join(f.root, "b.txt"), "one\n");
  writeFileSync(join(f.root, "slow.js"), "setTimeout(() => {}, 30000);\n");
  await f.run("edits", [read("a.txt"), edit("a.txt", "one", "two"), read("a.txt"), read("b.txt"), edit("b.txt", "one", "two"), read("a.txt")], []);
  await f.run("failures", [read("x1"), read("x2"), read("x3"), read("a.txt"), read("x4")], []);
  await f.run("slow", [[{ name: "run_cmd", args: { command: "node slow.js", timeoutSeconds: 1 } }]], []);
  expect(toolHabits(f.db)).toMatchObject({
    runs: 3, edits: 2, editsReread: 1, writes: 0, commandTimeouts: 1, commandStalls: 0,
    failureWarnings: 1, runsWithThreeFailuresInARow: 1, runsWithFiveFailuresInARow: 0, longestFailureStreak: 3,
  });
});
