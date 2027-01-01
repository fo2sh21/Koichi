import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { reviewerRun } from "./reviewer-run-fixture.ts";

let f: ReturnType<typeof reviewerRun>;
beforeEach(() => { f = reviewerRun(); });
afterEach(() => f.close());

test("the model still sees why a command was stopped when its output is far too long to show whole", async () => {
  writeFileSync(join(f.root, "chatty.js"), 'for (let i = 0; i < 6000; i++) console.log(i + " building module " + i); setInterval(() => {}, 1000);\n');
  await f.run("chatty", [[{ name: "run_cmd", args: { command: "node chatty.js", timeoutSeconds: 3 } }]], []);
  const result = f.payloads("chatty", "tool.result")[0]!.output as { timedOut?: boolean };
  expect(result).toMatchObject({ timedOut: true });
  expect(f.agentBodies.at(-1)).toContain("lines omitted");
  expect(f.agentBodies.at(-1)).toContain("[stopped: still running after 3s.");
});
