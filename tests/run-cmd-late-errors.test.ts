import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { reviewerRun } from "./reviewer-run-fixture.ts";

let f: ReturnType<typeof reviewerRun>;
beforeEach(() => { f = reviewerRun(); });
afterEach(() => f.close());

const PRINT = 'const line = (i) => console.log(("(pass) suite " + i + " handles errors").padEnd(90, " abc"));\n';

async function shown(id: string, script: string, timeoutSeconds = 30): Promise<string> {
  writeFileSync(join(f.root, "big.js"), PRINT + script);
  const outcome = await f.run(id, [[{ name: "run_cmd", args: { command: "node big.js", timeoutSeconds } }]], []);
  expect(outcome.status).toBe("succeeded");
  return f.agentBodies.at(-1)!;
}

test("the model sees errors printed after the first megabyte", async () => {
  const body = await shown("late", `for (let i = 0; i < 36000; i++) {
    line(i);
    if (i === 24000) console.log("error: expected 3, got 4 MIDDLE_FAILURE at src/a.ts:42");
  }
  console.log("error: 1 test failed LAST_FAILURE");\n`);
  expect(body).toContain("error: expected 3, got 4 MIDDLE_FAILURE at src/a.ts:42");
  expect(body).toContain("error: 1 test failed LAST_FAILURE");
  expect(body).toContain("(pass) suite 0 ");
  expect(body).toMatch(/output was 3\.\d MB/);
  expect(body).not.toContain("shows it all");
});

test("repeated warnings do not push the error out of view", async () => {
  const body = await shown("warnings", `for (let i = 0; i < 36000; i++) {
    console.log(("warning: unused variable v" + i).padEnd(90, " abc"));
    if (i === 24000) console.log("error: REAL_FAILURE");
  }\n`);
  expect(body).toContain("error: REAL_FAILURE");
});

test("the stop note and a late error both survive a timeout", async () => {
  const body = await shown("stopped", 'for (let i = 0; i < 36000; i++) { line(i); if (i === 24000) console.log("fatal: LATE_FAILURE"); }\nsetInterval(() => {}, 1000);\n', 4);
  expect(body).toContain("fatal: LATE_FAILURE");
  expect(body).toContain("[stopped: still running after 4s.");
});

test("an error survives when only escaping makes the output too long to store", async () => {
  const body = await shown("escaped", 'for (let i = 0; i < 900; i++) console.log(i === 450 ? "error: ESCAPED_FAILURE" : "\\t".repeat(1000));\n');
  expect(body).toContain("error: ESCAPED_FAILURE");
});
