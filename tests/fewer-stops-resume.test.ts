import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { effectivePermissions } from "../src/gateway/permissions/effective.ts";
import { resumeGraph } from "../src/graph/executor.ts";
import type { QuotaGate, QuotaWindow } from "../src/providers/quota-types.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";
import { reviewerRun, type Call } from "./reviewer-run-fixture.ts";

const permissions = effectivePermissions({ reviewer: { fewerStops: true } }, undefined);
let f: ReturnType<typeof reviewerRun>;
beforeEach(() => { f = reviewerRun(); });
afterEach(() => f.close());

describe("a paused run whose files or tools changed", () => {
  const window = (id: string, resetsAt: string | null): QuotaWindow => ({ id, percent: 95, resetsAt, limited: false, confidence: "reported" });
  const gate = (windows: QuotaWindow[], free = 1): QuotaGate => {
    let reads = 0;
    return {
      stopAtPercent: 90, minBalance: 0, everyTurns: 1,
      sources: [{ provider: "opencode-go", read: async () => ({ source: "opencode-go", fetchedAtMs: 1, windows: reads++ < free ? [] : windows }) }],
    } as QuotaGate;
  };
  const readThenPause = async (runId: string, over: object, windows = [window("rolling", null)]) => {
    writeFileSync(join(f.root, "a.txt"), "old\n");
    const out = await f.run(runId, [[{ name: "read_file", args: { path: "a.txt" } }]], [], { quota: gate(windows), ...over });
    expect(out).toMatchObject({ status: "paused", pauseReason: "budget_threshold" });
    return out;
  };
  const resume = (runId: string, over: object) => {
    const bodies: string[] = [];
    const provider = createStubProvider((req) => { bodies.push(JSON.stringify(req.body)); return stubTurn({ text: "finished" }); });
    return resumeGraph(f.db, runId, { mode: "build", smart: true, projectRoot: f.root, stateDir: join(f.base, "state"), sessionId: "sess", provider, model: "stub/main", ...over } as never).then((out) => ({ out, bodies }));
  };

  test("goes on after a file changed, and the agent is told which", async () => {
    await readThenPause("drift", { permissions });
    writeFileSync(join(f.root, "a.txt"), "theirs\n");
    const { out, bodies } = await resume("drift", { permissions });
    expect(out.status).toBe("succeeded");
    expect(bodies[0]).toContain("These files changed while the run was paused");
    expect(bodies[0]).toContain("a.txt");
    expect(f.payloads("drift", "pause.drift_detected")).toHaveLength(0);
    expect(f.payloads("drift", "ask.resolved")).toHaveLength(0);
  });

  test("still asks about changed files with the switch off, and that question stays a person's", async () => {
    await readThenPause("drift-off", {});
    writeFileSync(join(f.root, "a.txt"), "theirs\n");
    expect((await resume("drift-off", {})).out).toMatchObject({ status: "paused", driftDetected: true });
    expect((await resume("drift-off", { permissions })).out).toMatchObject({ status: "paused", driftDetected: true });
  });

  test("goes on after a tool changed, recorded as the harness's decision", async () => {
    const tools = [...defaultRegistry().tools.values()];
    const bumped = createRegistry(tools.map((t) => (t.name === "read_file" ? { ...t, schemaVersion: t.schemaVersion + 1 } : t)));
    const registry = createRegistry(tools);
    await readThenPause("tools-off", { registry });
    expect((await resume("tools-off", { registry: bumped })).out).toMatchObject({ status: "paused", pauseReason: "registry-changed" });
    await readThenPause("tools-on", { registry, permissions });
    expect((await resume("tools-on", { registry: bumped, permissions })).out.status).toBe("succeeded");
    expect(f.payloads("tools-on", "plan.registry_repinned")).toMatchObject([{ ackedBy: "kernel" }]);
  });

  test("an answer to the agent's question goes through after files and tools changed", async () => {
    writeFileSync(join(f.root, "a.txt"), "old\n");
    const tools = [...defaultRegistry().tools.values()];
    const bumped = createRegistry(tools.map((t) => (t.name === "read_file" ? { ...t, schemaVersion: t.schemaVersion + 1 } : t)));
    const calls: Call[][] = [[{ name: "read_file", args: { path: "a.txt" } }], [{ name: "ask_user", args: { question: "Which name?" } }]];
    expect(await f.run("asked", calls, [], { permissions, registry: createRegistry(tools) })).toMatchObject({ status: "paused", pauseReason: "awaiting-ask" });
    writeFileSync(join(f.root, "a.txt"), "theirs\n");
    const { out, bodies } = await resume("asked", { permissions, registry: bumped, answer: "Koi" });
    expect(out.status).toBe("succeeded");
    expect(bodies[0]).toContain("Koi");
    expect(bodies[0]).toContain("These files changed while the run was paused");
  });

  test("a call waiting for a person's yes keeps the question about changed files", async () => {
    writeFileSync(join(f.root, "a.txt"), "old\n");
    const calls: Call[][] = [[{ name: "read_file", args: { path: "a.txt" } }], [{ name: "write_file", args: { path: join(f.outside, "new.txt"), content: "new" } }]];
    expect(await f.run("pending", calls, [{ verdict: "ask", reason: "unsure" }])).toMatchObject({ status: "paused" });
    writeFileSync(join(f.root, "a.txt"), "theirs\n");
    expect((await resume("pending", { permissions })).out).toMatchObject({ status: "paused", driftDetected: true });
  });
});
