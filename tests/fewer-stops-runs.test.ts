import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { effectivePermissions } from "../src/gateway/permissions/effective.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { runGraph } from "../src/graph/executor.ts";
import { reviewerRun } from "./reviewer-run-fixture.ts";
import { scripted } from "./scripted-provider.ts";

const permissions = effectivePermissions({ reviewer: { fewerStops: true } }, undefined);
let f: ReturnType<typeof reviewerRun>;
beforeEach(() => { f = reviewerRun(); });
afterEach(() => f.close());

const target = () => join(f.outside, "made.txt").replace(/\\/g, "/");
const plan = (): GraphManifestSpec => ({
  id: "outside-plan",
  version: "1.0.0",
  tier: "plan",
  entryNodeId: "w",
  nodes: [
    { id: "w", kind: "act", tool: "write_file", args: { path: target(), content: "x" }, declaredEffectClass: "file_write" },
    { id: "s", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "w", to: "s" }],
});

describe("a plan that reaches outside the project", () => {
  test("still waits for a yes with the switch off", async () => {
    const out = await f.run("off", [], [{ verdict: "allow", reason: "ok" }], { graph: plan(), outsideRootPolicy: { allowedRoots: [f.outside] } });
    expect(out).toMatchObject({ status: "paused", pauseReason: "awaiting-plan-approval" });
  });

  test("starts with the switch on, and its call goes to the reviewer", async () => {
    const out = await f.run("on", [], [{ verdict: "allow", reason: "ok" }], { graph: plan(), outsideRootPolicy: { allowedRoots: [f.outside] }, permissions });
    expect(out).toMatchObject({ status: "done_unverified", reason: "unverified_effect" });
    expect(f.reviews).toHaveLength(1);
    expect(existsSync(target())).toBe(true);
  });

  test("the reviewer's no still stops that call", async () => {
    const out = await f.run("no", [], [{ verdict: "refuse", reason: "not asked for" }], { graph: plan(), outsideRootPolicy: { allowedRoots: [f.outside] }, permissions });
    expect(out.status).not.toBe("succeeded");
    expect(existsSync(target())).toBe(false);
  });

  test("the switch does nothing outside smart mode", async () => {
    const out = await f.run("build", [], [{ verdict: "allow", reason: "ok" }], { graph: plan(), outsideRootPolicy: { allowedRoots: [f.outside] }, permissions, smart: false });
    expect(out).toMatchObject({ status: "paused", pauseReason: "awaiting-plan-approval" });
  });
});

describe("a sub-plan larger than declared", () => {
  const parent: GraphManifestSpec = {
    id: "parent",
    version: "1.0.0",
    tier: "plan",
    entryNodeId: "r",
    planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read" },
    nodes: [
      { id: "r", kind: "reason", maxSurface: { maxNodes: 1, maxEdges: 1, maxDepth: 2, allowedTools: ["read_file"], maxEffectClass: "read" } },
      { id: "st", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "r", to: "st" }],
  };
  const child = (extra: Partial<GraphManifestSpec> = {}): GraphManifestSpec => ({
    id: "child",
    version: "1.0.0",
    tier: "plan",
    entryNodeId: "a",
    nodes: [
      { id: "a", kind: "condition", condition: { op: "eq", path: "x", value: 1 } },
      { id: "b", kind: "condition", condition: { op: "eq", path: "x", value: 1 } },
    ],
    edges: [{ from: "a", to: "b" }],
    ...extra,
  });
  const run = (id: string, over: object, sub = child(), from = parent) =>
    runGraph(f.db, id, from, { mode: "build", smart: true, projectRoot: f.root, stateDir: join(f.base, "state"), approvePlan: true, provider: scripted([{ stopReason: "completed", emitSubgraph: sub }]), ...over });

  test("waits with the switch off, and goes on with a note with it on", async () => {
    expect(await run("sub-off", {})).toMatchObject({ status: "paused", pauseReason: "awaiting-amendment" });
    expect((await run("sub-on", { permissions })).status).toBe("succeeded");
    expect(f.payloads("sub-on", "subgraph.emitted")[0]!.overSurface).toContain("maxNodes");
  });

  test("loosening a rule the person set still fails", async () => {
    const out = await run("loose", { permissions }, child({ constraints: [{ id: "few", maxFiles: 9 }] }), { ...parent, constraints: [{ id: "few", maxFiles: 2 }] });
    expect(out).toMatchObject({ status: "failed", reason: "amendment_rejected" });
  });
});
