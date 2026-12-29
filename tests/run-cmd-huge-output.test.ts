import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { reviewerRun } from "./reviewer-run-fixture.ts";

let f: ReturnType<typeof reviewerRun>;
beforeEach(() => { f = reviewerRun(); });
afterEach(() => f.close());

async function runScript(id: string, script: string, timeoutSeconds = 30) {
  writeFileSync(join(f.root, "big.js"), script);
  const outcome = await f.run(id, [[{ name: "run_cmd", args: { command: "node big.js", timeoutSeconds } }]], []);
  expect(outcome.status).toBe("succeeded");
  const results = f.payloads(id, "tool.result");
  expect(results).toHaveLength(1);
  return results[0]!.output as { output: string; truncated: boolean; timedOut?: boolean };
}

test("output over the blob limit is trimmed and the run continues", async () => {
  const result = await runScript("lines", 'for (let i = 0; i < 15000; i++) console.log(("line " + i + " ").padEnd(90, "abc def "));\n');
  expect(result.truncated).toBe(true);
  expect(result.output).toStartWith("line 0 ");
  expect(result.output).toContain("full output in blob");
  expect(f.agentBodies.at(-1)).toContain("lines omitted");
});

test("output that only passes the limit once escaped is marked truncated", async () => {
  const result = await runScript("escaped", 'for (let i = 0; i < 700; i++) console.log("\\t".repeat(1000));\n');
  expect(result.truncated).toBe(true);
  expect(result.output).toContain("full output in blob");
});

test("the stop note survives when the output is over the blob limit", async () => {
  const result = await runScript("stopped", 'for (let i = 0; i < 15000; i++) console.log("x".repeat(90)); setInterval(() => {}, 1000);\n', 3);
  expect(result).toMatchObject({ timedOut: true, truncated: true });
  expect(result.output).toContain("[stopped: still running after 3s.");
  expect(f.agentBodies.at(-1)).toContain("[stopped: still running after 3s.");
});
