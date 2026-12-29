import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { effectivePermissions } from "../src/gateway/permissions/effective.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { reviewerRun, type Call } from "./reviewer-run-fixture.ts";

let f: ReturnType<typeof reviewerRun>;
beforeEach(() => { f = reviewerRun(); });
afterEach(() => f.close());

const warnings = (runId: string) => f.payloads(runId, "loop.warn").filter((p) => p.reason === "repeated_failures_warning").map((p) => p.count);
const missing = (n: number): Call[][] => Array.from({ length: n }, (_, i) => [{ name: "read_file", args: { path: `missing-${i}.txt` } }]);
const NOTE = "failures in a row; at 5 the run can be stopped";

describe("the model is warned before repeated failures stop the run", () => {
  test("the request after the third failure carries the warning, and earlier ones do not", async () => {
    const out = await f.run("tools", missing(3), []);
    expect(out.status).toBe("succeeded");
    expect(f.agentBodies.map((b) => b.includes(NOTE))).toEqual([false, false, false, true]);
    expect(warnings("tools")).toEqual([3]);
  });

  test("the stop itself still comes at the fifth failure", async () => {
    expect(await f.run("stop", missing(9), [])).toMatchObject({ status: "paused", pauseReason: "repeated_failures" });
    expect(f.agentBodies).toHaveLength(5);
    expect(warnings("stop")).toEqual([3, 4]);
  });

  test("a call that works resets the count", async () => {
    await f.run("reset", [...missing(2), [{ name: "list_dir", args: { path: "." } }], ...missing(2)], []);
    expect(warnings("reset")).toEqual([]);
  });

  test("denied calls are warned about", async () => {
    const denied: Call[][] = Array.from({ length: 3 }, (_, i) => [{ name: "run_cmd", args: { command: `git commit -m m${i}` } }]);
    await f.run("denied", denied, []);
    expect(f.payloads("denied", "tool.denied")).toHaveLength(3);
    expect(f.agentBodies.at(-1)).toContain(NOTE);
  });

  test("malformed calls are warned about", async () => {
    let turn = 0;
    const bodies: string[] = [];
    const provider = createStubProvider((req) => {
      bodies.push(JSON.stringify(req.body ?? {}));
      return turn++ < 3 ? stubTurn({ calls: [{ id: `b${turn}`, name: "read_file", args: '{"path": ' }] }) : stubTurn({ text: "finished" });
    });
    await f.run("broken", [], [], { provider });
    expect(bodies.map((b) => b.includes(NOTE))).toEqual([false, false, false, true]);
  });

  test("auto mode is warned too", async () => {
    const graph = { ...buildReActGraph({ id: "auto", prompt: "work", maxIterations: 12, declaredEffectClass: "process_spawn" }), tier: "auto" as const };
    await f.run("auto", missing(3), [], { graph });
    expect(f.agentBodies.at(-1)).toContain(NOTE);
  });

  test("with fewer stops, the warning comes before the second chance", async () => {
    const permissions = effectivePermissions({ reviewer: { fewerStops: true } }, undefined);
    expect((await f.run("fewer", missing(5), [], { permissions })).status).toBe("succeeded");
    expect(f.payloads("fewer", "loop.warn").map((p) => p.reason)).toEqual(["repeated_failures_warning", "repeated_failures_warning", "breaker_second_chance"]);
  });

  test("a limit of two leaves no room for a warning", async () => {
    await f.run("small", missing(2), [], { maxConsecutiveFailures: 2 });
    expect(warnings("small")).toEqual([]);
  });
});
