import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startRun } from "../src/core/event-log.ts";
import { acquireWorkspaceLease, releaseWorkspaceLease } from "../src/core/lease.ts";
import { effectivePermissions } from "../src/gateway/permissions/effective.ts";
import { resumeGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { reviewerRun } from "./reviewer-run-fixture.ts";

const permissions = effectivePermissions({ reviewer: { fewerStops: true } }, undefined);
let f: ReturnType<typeof reviewerRun>;
beforeEach(() => { f = reviewerRun(); });
afterEach(() => f.close());

const warned = (runId: string, reason: string) => f.payloads(runId, "loop.warn").filter((p) => p.reason === reason);
describe("another run holds the project", () => {
  const write: GraphManifestSpec = {
    id: "w", version: "1.0.0", tier: "direct", entryNodeId: "w1",
    nodes: [{ id: "w1", kind: "act", tool: "write_file", args: { path: "a.txt", content: "v1" } }, { id: "s1", kind: "stop", stopDisposition: "succeeded" }],
    edges: [{ from: "w1", to: "s1" }],
  };
  const hold = () => {
    startRun(f.db, "holder");
    return acquireWorkspaceLease(f.db, "holder", [f.root], { stateDir: join(f.base, "state") });
  };

  test("the run waits and goes on when it is free", async () => {
    const lease = hold();
    const timer = setTimeout(() => releaseWorkspaceLease(f.db, "holder", lease), 60);
    const out = await f.run("waits", [], [], { graph: write, permissions, leaseRetryGapsMs: Array(400).fill(25) });
    clearTimeout(timer);
    expect(["succeeded", "done_unverified"]).toContain(out.status);
    expect(readFileSync(join(f.root, "a.txt"), "utf8")).toBe("v1");
    expect(warned("waits", "lease_wait")).toHaveLength(1);
  });

  test("it pauses when the wait runs out, and the resume waits too", async () => {
    const lease = hold();
    const over = { graph: write, permissions, leaseRetryGapsMs: [5, 5] };
    expect(await f.run("gives-up", [], [], over)).toMatchObject({ status: "paused", pauseReason: "awaiting-lease" });
    const timer = setTimeout(() => releaseWorkspaceLease(f.db, "holder", lease), 60);
    const out = await resumeGraph(f.db, "gives-up", { mode: "build", smart: true, permissions, projectRoot: f.root, stateDir: join(f.base, "state"), leaseRetryGapsMs: Array(400).fill(25) });
    clearTimeout(timer);
    expect(["succeeded", "done_unverified"]).toContain(out.status);
  });

  test("stopping the run ends the wait", async () => {
    const lease = hold();
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 30);
    const out = await f.run("stopped", [], [], { graph: write, permissions, leaseRetryGapsMs: [60_000], signal: stop.signal });
    expect(out.status).toBe("interrupted");
    releaseWorkspaceLease(f.db, "holder", lease);
  });

  test("a write is refused when the file changed during the wait", async () => {
    let turn = 0;
    const agent = createStubProvider((req) => {
      if (JSON.stringify(req.body).includes("You review one proposed tool call")) return stubTurn({ text: JSON.stringify({ verdict: "allow", reason: "asked for", cutMatters: false }) });
      turn++;
      if (turn === 1) return stubTurn({ calls: [{ id: "r", name: "read_file", args: { path: f.note } }] });
      if (turn > 2) return stubTurn({ text: "finished" });
      startRun(f.db, "holder");
      const lease = acquireWorkspaceLease(f.db, "holder", [f.outside], { stateDir: join(f.base, "state") });
      setTimeout(() => {
        writeFileSync(f.note, "theirs");
        releaseWorkspaceLease(f.db, "holder", lease);
      }, 60);
      return stubTurn({ calls: [{ id: "w", name: "write_file", args: { path: f.note, content: "mine" } }] });
    });
    await f.run("stale", [], [], { provider: agent, permissions, leaseRetryGapsMs: Array(400).fill(25) });
    expect(warned("stale", "lease_wait")).toHaveLength(1);
    expect(f.payloads("stale", "tool.denied").at(-1)).toMatchObject({ reason: expect.stringContaining("changed since it was read") });
    expect(readFileSync(f.note, "utf8")).toBe("theirs");
  });
});
