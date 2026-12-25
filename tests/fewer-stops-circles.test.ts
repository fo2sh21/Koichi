import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { effectivePermissions } from "../src/gateway/permissions/effective.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { reviewerRun, type Call } from "./reviewer-run-fixture.ts";

const permissions = effectivePermissions({ reviewer: { fewerStops: true } }, undefined);
let f: ReturnType<typeof reviewerRun>;
beforeEach(() => { f = reviewerRun(); });
afterEach(() => f.close());

const warned = (runId: string, reason: string) => f.payloads(runId, "loop.warn").filter((p) => p.reason === reason);
const missing = (n: number): Call[][] => Array.from({ length: n }, (_, i) => [{ name: "read_file", args: { path: `missing-${i}.txt` } }]);

describe("a run that goes in circles", () => {
  const same = (n: number): Call[][] => Array.from({ length: n }, () => [{ name: "list_dir", args: { path: "." } }]);

  test("is told once to change its approach and can still finish", async () => {
    const off = await f.run("off", missing(5), []);
    expect(off.status).toBe("paused");
    const on = await f.run("on", missing(5), [], { permissions });
    expect(on.status).toBe("succeeded");
    expect(warned("on", "breaker_second_chance")).toHaveLength(1);
    expect(f.agentBodies.some((b) => b.includes("You are going in circles"))).toBe(true);
  });

  test("stops the second time", async () => {
    const out = await f.run("twice", missing(12), [], { permissions });
    expect(out).toMatchObject({ status: "paused", pauseReason: "repeated_failures" });
    expect(warned("twice", "breaker_second_chance")).toHaveLength(1);
  });

  test("the same call over and over gets one warning, then stops", async () => {
    const out = await f.run("same", same(12), [], { permissions });
    expect(out).toMatchObject({ status: "paused", pauseReason: "repeated_call" });
    expect(warned("same", "breaker_second_chance")).toHaveLength(1);
  });

  test("malformed calls count the same way", async () => {
    let turn = 0;
    const broken = (n: number) => createStubProvider(() => (turn++ < n ? stubTurn({ calls: [{ id: `b${turn}`, name: "read_file", args: '{"path": ' }] }) : stubTurn({ text: "finished" })));
    expect((await f.run("broken-off", [], [], { provider: broken(5) })).status).toBe("paused");
    turn = 0;
    expect((await f.run("broken-once", [], [], { provider: broken(5), permissions })).status).toBe("succeeded");
    turn = 0;
    expect(await f.run("broken-twice", [], [], { provider: broken(20), permissions })).toMatchObject({ status: "paused" });
    expect(warned("broken-twice", "breaker_second_chance")).toHaveLength(1);
  });
});
