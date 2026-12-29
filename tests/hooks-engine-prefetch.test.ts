import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { startGroupPrefetch } from "../src/graph/engine/batch-prefetch.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { makeHookHarness, type HookHarness } from "./hooks-engine-helpers.ts";

const harnesses: HookHarness[] = [];
const dbs: Array<ReturnType<typeof openLog>> = [];

function makeRc(h: HookHarness, hooks?: ReturnType<HookHarness["openHooks"]>) {
  const db = openLog(":memory:");
  dbs.push(db);
  const registry = defaultRegistry();
  const manifest = buildReActGraph({ id: "t", tier: "direct", prompt: "run" });
  const desugared = desugarManifest(manifest, { projectRoot: h.projectRoot, registry });
  const persisted = {
    v: 2 as const,
    desugarVersion: 1,
    runId: "r1",
    manifest,
    registrySnapshot: desugared.registrySnapshot,
    planEnvelope: desugared.planEnvelope,
    cursor: {
      currentNodeId: desugared.entryNodeId,
      frames: [],
      stateEntries: [],
      observations: [],
      trackedPaths: [],
      consecutiveFailures: 0,
      callHistory: [],
      repairCounts: [],
      pendingProposal: null,
    },
  };
  return new RunContext(
    db,
    desugared,
    persisted,
    { mode: "build", projectRoot: h.projectRoot, stateDir: h.stateDir, registry, ...(hooks ? { hooks } : {}) },
    {},
    new Set(),
    Date.now(),
  );
}

afterEach(async () => {
  for (const db of dbs.splice(0)) db.close();
  for (const h of harnesses.splice(0)) await h.cleanup();
});

describe("batch prefetch with bodyguard hooks", () => {
  test("never starts guarded calls early for approved or changed bodyguards", () => {
    const h = makeHookHarness("lma-prefetch-guard-");
    harnesses.push(h);
    writeFileSync(join(h.projectRoot, "a.txt"), "hello\n");
    writeFileSync(join(h.projectRoot, "b.txt"), "world\n");
    const script = h.writeScript("allow.js", `console.log('{"decision":"allow"}');`);

    const unhooked = makeRc(h);
    const proposals = [
      { tool: "read_file", args: { path: "a.txt" } },
      { tool: "read_file", args: { path: "b.txt" } },
    ];
    expect(startGroupPrefetch(unhooked, proposals, [0, 1]).size).toBe(2);

    h.writeConfig({ g: { job: "bodyguard", command: process.execPath, args: [script], tools: ["read_file"] } });
    h.approveAll();
    const hooks = h.openHooks();
    const guarded = makeRc(h, hooks);
    expect(startGroupPrefetch(guarded, proposals, [0, 1]).size).toBe(0);

    writeFileSync(script, `console.log('{"decision":"allow"}'); // modified`);
    expect(startGroupPrefetch(guarded, proposals, [0, 1]).size).toBe(0);
  });

  test("still prefetches tools not covered by an approved guard", () => {
    const h = makeHookHarness("lma-prefetch-other-");
    harnesses.push(h);
    writeFileSync(join(h.projectRoot, "a.txt"), "hello\n");
    const script = h.writeScript("allow.js", `console.log('{"decision":"allow"}');`);
    h.writeConfig({ g: { job: "bodyguard", command: process.execPath, args: [script], tools: ["write_file"] } });
    h.approveAll();
    const hooks = h.openHooks();
    const rc = makeRc(h, hooks);
    const proposals = [{ tool: "read_file", args: { path: "a.txt" } }];
    expect(startGroupPrefetch(rc, proposals, [0]).size).toBe(1);
  });

  test("does not skip prefetch when guard is new and unapproved", () => {
    const h = makeHookHarness("lma-prefetch-new-");
    harnesses.push(h);
    writeFileSync(join(h.projectRoot, "a.txt"), "hello\n");
    const script = h.writeScript("allow.js", `console.log('{"decision":"allow"}');`);
    h.writeConfig({ g: { job: "bodyguard", command: process.execPath, args: [script], tools: ["read_file"] } });
    const hooks = h.openHooks();
    const rc = makeRc(h, hooks);
    const proposals = [{ tool: "read_file", args: { path: "a.txt" } }];
    expect(startGroupPrefetch(rc, proposals, [0]).size).toBe(1);
  });
});
