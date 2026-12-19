import { expect, test } from "bun:test";
import { runTaskTests } from "../evals/context/replay.ts";

test("runTaskTests reports a throwing test run as a test failure", async () => {
  const r = await runTaskTests(["true"], ".", 1000, async () => {
    throw new Error("ENOENT: uv_spawn 'bun'");
  });
  expect(r).toEqual({ testsOk: false, testTail: "test run failed to start: ENOENT: uv_spawn 'bun'", testsError: true });
});

test("runTaskTests maps exit 0 to passing with no tail", async () => {
  const r = await runTaskTests(["true"], ".", 1000, async () => ({ exitCode: 0, stdout: "ok", stderr: "" }));
  expect(r).toEqual({ testsOk: true, testTail: "" });
  expect("testsError" in r).toBe(false);
});

test("runTaskTests maps exit 1 to failing with the tail", async () => {
  const r = await runTaskTests(["true"], ".", 1000, async () => ({ exitCode: 1, stdout: "out", stderr: "err" }));
  expect(r).toEqual({ testsOk: false, testTail: "outerr" });
  expect("testsError" in r).toBe(false);
});
