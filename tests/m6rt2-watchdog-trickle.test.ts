import { expect, test } from "bun:test";
import {
  markStreamActivity,
  runWithInactivityTimeout,
} from "../src/graph/engine/guards.ts";
import type { RunContext } from "../src/graph/engine/run-context.ts";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

test("a trickle of stream activity must not extend the inactivity deadline forever", async () => {
  const rc = {
    watchdogMs: 200,
    lastProgressAtMs: Date.now(),
    lastStreamAtMs: 0,
    opts: {},
  } as unknown as RunContext;
  await expect(
    runWithInactivityTimeout(rc, "summary", async () => {
      for (let i = 0; i < 10; i++) {
        await sleep(100);
        markStreamActivity(rc);
      }
      return "hung-but-alive";
    }),
  ).rejects.toThrow("inactivity watchdog");
});
