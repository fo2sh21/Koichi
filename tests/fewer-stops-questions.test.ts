import { afterEach, beforeEach, expect, test } from "bun:test";
import { effectivePermissions } from "../src/gateway/permissions/effective.ts";
import { reviewerRun } from "./reviewer-run-fixture.ts";

const permissions = effectivePermissions({ reviewer: { fewerStops: true } }, undefined);
let f: ReturnType<typeof reviewerRun>;
beforeEach(() => { f = reviewerRun(); });
afterEach(() => f.close());

test("the agent is told to ask only when a wrong guess is costly, only with the switch on", async () => {
  await f.run("ask-off", [], []);
  await f.run("ask-on", [], [], { permissions });
  expect(f.agentBodies.map((b) => b.includes("Questions: use ask_user only when"))).toEqual([false, true]);
});
