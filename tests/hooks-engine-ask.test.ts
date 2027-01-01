import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import type { Scope } from "../src/protocol/common.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { humanAdmin, makeHookHarness, type HookHarness } from "./hooks-engine-helpers.ts";
import { scripted } from "./scripted-provider.ts";

const harnesses: HookHarness[] = [];
const dbs: Array<ReturnType<typeof openLog>> = [];

function createHarness() {
  const h = makeHookHarness("lma-hook-ask-");
  harnesses.push(h);
  const db = openLog(":memory:");
  dbs.push(db);
  return { h, db, registry: defaultRegistry() };
}

afterEach(async () => {
  for (const db of dbs.splice(0)) db.close();
  for (const h of harnesses.splice(0)) await h.cleanup();
});

const nodeCmd = process.execPath;

describe("asking about new or changed hooks", () => {
  test("build asks once per hook content with card and hash, and approves only for human admin", async () => {
    const { h, db, registry } = createHarness();
    writeFileSync(join(h.projectRoot, "a.txt"), "hello\n");
    const script = h.writeScript("n.js", `process.exit(0);`);
    h.writeConfig({ note: { job: "notify", command: nodeCmd, args: [script], on: ["settled"] } });
    const hooks = h.openHooks();

    const provider = scripted([
      { proposals: [{ tool: "read_file", args: { path: "a.txt" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const paused = await runGraph(db, "r1", buildReActGraph({ id: "t", tier: "direct", prompt: "go" }), {
      mode: "build",
      attended: true,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      hooks,
    });
    expect(paused.status).toBe("paused");
    expect(paused.pauseReason).toBe("awaiting-ask");
    const pauseEv = paused.events.findLast((e) => e.kind === "run.paused")!;
    const pausePayload = JSON.parse(pauseEv.payload);
    expect(pausePayload.outsideItem?.kind).toBe("hook");
    expect(pausePayload.outsideItem?.name).toBe("note");
    expect(Array.isArray(pausePayload.card)).toBe(true);

    const nonAdmin = { clientId: "x", name: "viewer", kind: "human" as const, scopes: ["approve"] as Scope[], projects: [] as string[] };
    const resumedNonAdmin = await resumeGraph(db, "r1", {
      mode: "build",
      attended: true,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      humanApprovalId: "a1",
      outsideApprover: nonAdmin,
      hooks,
    });
    expect(resumedNonAdmin.status).toBe("succeeded");
    expect(h.approvals.list()).toHaveLength(0);
    expect(resumedNonAdmin.events.some((e) => e.kind === "loop.warn" && String(JSON.parse(e.payload).message).includes("admin"))).toBe(true);

    const p2 = scripted([
      { proposals: [{ tool: "read_file", args: { path: "a.txt" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const paused2 = await runGraph(db, "r2", buildReActGraph({ id: "t", tier: "direct", prompt: "go" }), {
      mode: "build",
      attended: true,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider: p2,
      model: "stub",
      hooks,
    });
    expect(paused2.status).toBe("paused");
    const resumedAdmin = await resumeGraph(db, "r2", {
      mode: "build",
      attended: true,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider: p2,
      model: "stub",
      humanApprovalId: "a2",
      outsideApprover: humanAdmin,
      hooks,
    });
    expect(resumedAdmin.status).toBe("succeeded");
    expect(h.approvals.list().some((a) => a.kind === "hook" && a.name === "note")).toBe(true);
  });

  test("smart mode holds new hook question without pausing and lets tool call run", async () => {
    const { h, db, registry } = createHarness();
    writeFileSync(join(h.projectRoot, "a.txt"), "hello\n");
    const script = h.writeScript("j.js", `process.exit(0);`);
    h.writeConfig({ fmt: { job: "janitor", command: nodeCmd, args: [script] } });
    const hooks = h.openHooks(true);

    const provider = scripted([
      { proposals: [{ tool: "read_file", args: { path: "a.txt" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const out = await runGraph(db, "r1", buildReActGraph({ id: "t", tier: "direct", prompt: "go" }), {
      mode: "build",
      attended: true,
      smart: true,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      hooks,
    });
    expect(out.status).toBe("succeeded");
    const held = out.events.filter((e) => e.kind === "action.held" && JSON.parse(e.payload).outsideItem?.kind === "hook");
    expect(held).toHaveLength(1);
    expect(out.events.filter((e) => e.kind === "tool.result")).toHaveLength(1);
  });

  test("plan mode never asks and unattended warns once without asking", async () => {
    const { h, db, registry } = createHarness();
    writeFileSync(join(h.projectRoot, "a.txt"), "hello\n");
    const script = h.writeScript("n.js", `process.exit(0);`);
    h.writeConfig({ note: { job: "notify", command: nodeCmd, args: [script] } });
    const hooks = h.openHooks();

    const pPlan = scripted([
      { proposals: [{ tool: "read_file", args: { path: "a.txt" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const outPlan = await runGraph(db, "r-plan", buildReActGraph({ id: "t", tier: "direct", prompt: "go" }), {
      mode: "plan",
      attended: true,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider: pPlan,
      model: "stub",
      hooks,
    });
    expect(outPlan.status).toBe("succeeded");
    expect(outPlan.events.filter((e) => e.kind === "action.held" || e.kind === "loop.warn")).toHaveLength(0);

    const pUnatt = scripted([
      { proposals: [{ tool: "read_file", args: { path: "a.txt" } }] },
      { proposals: [{ tool: "read_file", args: { path: "a.txt" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const outUnatt = await runGraph(db, "r-unatt", buildReActGraph({ id: "t", tier: "direct", prompt: "go" }), {
      mode: "build",
      attended: false,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider: pUnatt,
      model: "stub",
      hooks,
    });
    expect(outUnatt.status).toBe("succeeded");
    const warns = outUnatt.events.filter((e) => e.kind === "loop.warn" && JSON.parse(e.payload).outsideItem?.kind === "hook");
    expect(warns).toHaveLength(1);
  });

  test("untrusted folder never asks about a janitor hook", async () => {
    const { h, db, registry } = createHarness();
    writeFileSync(join(h.projectRoot, "a.txt"), "hello\n");
    const script = h.writeScript("j.js", `process.exit(0);`);
    h.writeConfig({ fmt: { job: "janitor", command: nodeCmd, args: [script] } });
    const hooks = h.openHooks(false);

    const provider = scripted([
      { proposals: [{ tool: "read_file", args: { path: "a.txt" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const out = await runGraph(db, "r1", buildReActGraph({ id: "t", tier: "direct", prompt: "go" }), {
      mode: "build",
      attended: true,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      hooks,
    });
    expect(out.status).toBe("succeeded");
    expect(out.events.filter((e) => e.kind === "action.held" || e.kind === "run.paused")).toHaveLength(0);
  });

  test("saying no keeps a new hook off while allowing the call, and changed bodyguard still blocks", async () => {
    const { h, db, registry } = createHarness();
    writeFileSync(join(h.projectRoot, "a.txt"), "hello\n");
    const nScript = h.writeScript("n.js", `process.exit(0);`);
    h.writeConfig({ note: { job: "notify", command: nodeCmd, args: [nScript] } });
    const hooks = h.openHooks();
    const p1 = scripted([
      { proposals: [{ tool: "read_file", args: { path: "a.txt" } }] },
      { proposals: [{ tool: "read_file", args: { path: "a.txt" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const paused = await runGraph(db, "r-no", buildReActGraph({ id: "t", tier: "direct", prompt: "go" }), {
      mode: "build",
      attended: true,
      sessionId: "sess-no",
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider: p1,
      model: "stub",
      hooks,
    });
    expect(paused.pauseReason).toBe("awaiting-ask");
    const afterNo = await resumeGraph(db, "r-no", {
      mode: "build",
      attended: true,
      sessionId: "sess-no",
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider: p1,
      model: "stub",
      denyAsk: true,
      hooks,
    });
    expect(afterNo.status).toBe("succeeded");
    expect(h.approvals.list()).toHaveLength(0);
    expect(afterNo.events.filter((e) => e.kind === "grant.denied")).toHaveLength(0);
    expect(afterNo.events.filter((e) => e.kind === "tool.denied")).toHaveLength(0);
    expect(afterNo.events.filter((e) => e.kind === "tool.result")).toHaveLength(2);
    const refDenied = JSON.parse(
      paused.events.findLast((e) => e.kind === "run.paused")!.payload,
    ).outsideItem;
    expect(refDenied?.kind).toBe("hook");

    const p2 = scripted([
      { proposals: [{ tool: "read_file", args: { path: "a.txt" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const secondCall = await runGraph(db, "r-no-2", buildReActGraph({ id: "t", tier: "direct", prompt: "go" }), {
      mode: "build",
      attended: true,
      sessionId: "r-no",
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider: p2,
      model: "stub",
      hooks,
    });
    expect(secondCall.status).toBe("succeeded");
    expect(secondCall.events.filter((e) => e.kind === "run.paused")).toHaveLength(0);
    expect(secondCall.events.filter((e) => e.kind === "tool.result")).toHaveLength(1);

    const gScript = h.writeScript("g.js", `console.log('{"decision":"allow"}');`);
    h.writeConfig({ guard: { job: "bodyguard", command: nodeCmd, args: [gScript] } });
    h.approveAll();
    const gHooks = h.openHooks();
    writeFileSync(gScript, `console.log('{"decision":"allow"}'); // changed`);
    const p3 = scripted([
      { proposals: [{ tool: "read_file", args: { path: "a.txt" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const pausedGuard = await runGraph(db, "r-g", buildReActGraph({ id: "t", tier: "direct", prompt: "go" }), {
      mode: "build",
      attended: true,
      sessionId: "sess-g",
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider: p3,
      model: "stub",
      hooks: gHooks,
    });
    expect(pausedGuard.pauseReason).toBe("awaiting-ask");
    const afterGuardNo = await resumeGraph(db, "r-g", {
      mode: "build",
      attended: true,
      sessionId: "sess-g",
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider: p3,
      model: "stub",
      denyAsk: true,
      hooks: gHooks,
    });
    expect(afterGuardNo.events.filter((e) => e.kind === "grant.denied")).toHaveLength(0);
    const guardDenied = afterGuardNo.events.filter(
      (e) => e.kind === "tool.denied" && JSON.parse(e.payload).refusedBy === "hook",
    );
    expect(guardDenied).toHaveLength(1);
    expect(afterGuardNo.events.filter((e) => e.kind === "tool.approved")).toHaveLength(0);
  });

  test("saying no to a hook card still asks the tool call's own question if it needs one, and run grant never grants tool", async () => {
    const { h, db, registry } = createHarness();
    const nScript = h.writeScript("n.js", `process.exit(0);`);
    h.writeConfig({ note: { job: "notify", command: nodeCmd, args: [nScript] } });
    const hooks = h.openHooks();
    const p1 = scripted([
      { proposals: [{ tool: "write_file", args: { path: "x.txt", content: "hi" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const pausedHook = await runGraph(db, "r-own", buildReActGraph({ id: "t", tier: "direct", prompt: "go" }), {
      mode: "build",
      attended: true,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider: p1,
      model: "stub",
      hooks,
    });
    expect(JSON.parse(pausedHook.events.findLast((e) => e.kind === "run.paused")!.payload).outsideItem?.kind).toBe("hook");
    const pausedTool = await resumeGraph(db, "r-own", {
      mode: "build",
      attended: true,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider: p1,
      model: "stub",
      denyAsk: true,
      hooks,
    });
    expect(pausedTool.status).toBe("paused");
    expect(JSON.parse(pausedTool.events.findLast((e) => e.kind === "run.paused")!.payload).outsideItem).toBeUndefined();

    const p2 = scripted([
      { proposals: [{ tool: "write_file", args: { path: "y.txt", content: "hi" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const pausedGrant = await runGraph(db, "r-grant", buildReActGraph({ id: "t", tier: "direct", prompt: "go" }), {
      mode: "build",
      attended: true,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider: p2,
      model: "stub",
      hooks,
    });
    expect(pausedGrant.status).toBe("paused");
    const afterGrant = await resumeGraph(db, "r-grant", {
      mode: "build",
      attended: true,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider: p2,
      model: "stub",
      humanApprovalId: "a-grant",
      grantScope: "run",
      outsideApprover: humanAdmin,
      hooks,
    });
    expect(afterGrant.events.filter((e) => e.kind === "grant.recorded")).toHaveLength(0);
  });

  test("auto tier with attended true holds new hook question without pausing instead of warning", async () => {
    const { h, db, registry } = createHarness();
    writeFileSync(join(h.projectRoot, "a.txt"), "hello\n");
    const script = h.writeScript("n.js", `process.exit(0);`);
    h.writeConfig({ note: { job: "notify", command: nodeCmd, args: [script] } });
    const hooks = h.openHooks();
    const provider = scripted([
      { proposals: [{ tool: "read_file", args: { path: "a.txt" } }] },
      { finalAnswer: "done", stopReason: "completed" },
    ]);
    const out = await runGraph(db, "r-auto-att", buildReActGraph({ id: "t", tier: "auto", prompt: "go" }), {
      mode: "build",
      attended: true,
      projectRoot: h.projectRoot,
      stateDir: h.stateDir,
      registry,
      provider,
      model: "stub",
      hooks,
    });
    expect(out.status).toBe("succeeded");
    expect(out.events.filter((e) => e.kind === "action.held" && JSON.parse(e.payload).outsideItem?.kind === "hook")).toHaveLength(1);
    expect(out.events.filter((e) => e.kind === "loop.warn" && JSON.parse(e.payload).outsideItem?.kind === "hook")).toHaveLength(0);
    expect(out.events.filter((e) => e.kind === "tool.result")).toHaveLength(1);
  });
});
