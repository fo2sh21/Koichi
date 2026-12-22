import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { activeGrants, recordGrant } from "../src/gateway/grants.ts";
import { denyPendingAsk, grantForResume, grantPendingRunScope, pendingGrantKey } from "../src/graph/engine/resume-grants.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

function setup() {
  const base = mkdtempSync(join(tmpdir(), "rt9-b2-"));
  const stateDir = join(base, "state");
  const proj = join(base, "proj");
  const scratch = join(base, "scratch");
  const prevCfg = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_USER_CONFIG = join(stateDir, "config.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(proj, { recursive: true });
  mkdirSync(scratch, { recursive: true });
  writeFileSync(join(proj, "inside.txt"), "one\n", "utf8");

  const db = openLog(":memory:");
  const runId = "rt9-b2";
  startRun(db, runId);
  const reg = defaultRegistry();
  recordGrant(db, runId, { scope: "run", tool: "write_file", grantKey: "write_file", taint: false, registryVersion: reg.version }, "user");
  recordGrant(db, runId, { scope: "run", tool: "edit_file", grantKey: "edit_file", taint: false, registryVersion: reg.version }, "user");
  const cleanup = () => {
    db.close();
    if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = prevCfg;
    rmSync(base, { recursive: true, force: true });
  };
  return { base, stateDir, proj, scratch, db, runId, reg, cleanup };
}

test("rt9 #413: a denied pending ask records no run grant", () => {
  const { proj, stateDir, reg, cleanup } = setup();
  try {
    const db2 = openLog(":memory:");
    const runId2 = "rt9-b2-stale";
    startRun(db2, runId2);
    const stalePending = {
      proposalEventId: 10,
      nodeId: "n1",
      tool: "edit_file",
      args: { path: ".env", old_string: "A", new_string: "B" },
      deferred: false,
    };
    const ctx = { mode: "build" as const, projectRoot: proj, registry: reg, stateDir };
    const pk = pendingGrantKey(db2, runId2, stalePending as any, ctx);
    const g = grantPendingRunScope(db2, runId2, stalePending as any, ctx);
    const fired: unknown[] = [];
    grantForResume(db2, runId2, stalePending as any, {
      mode: "build", projectRoot: proj, registry: reg, stateDir,
      onRunGrant: (grant: unknown) => fired.push(grant),
    } as any, { allowedTools: [...reg.tools.keys()], maxEffectClass: "read" });
    const recordedEvents = readRun(db2, runId2).filter((e) => e.kind === "grant.recorded");
    expect({
      key: pk.grantKey,
      returned: g,
      active: activeGrants(db2, runId2, reg.version).length,
      recordedEvents: recordedEvents.length,
      onRunGrantCalls: fired.length,
    }).toEqual({
      key: "edit_file",
      returned: null,
      active: 0,
      recordedEvents: 0,
      onRunGrantCalls: 0,
    });
    db2.close();
  } finally {
    cleanup();
  }
});

test("rt9 #413: denyPendingAsk keeps the No when check stops denying for another reason", () => {
  const { proj, stateDir, reg, cleanup } = setup();
  try {
    const db2 = openLog(":memory:");
    const runId2 = "rt9-b2-regression";
    startRun(db2, runId2);
    const args = { path: join(proj, "out.txt"), content: "x" };
    const pending = { proposalEventId: 11, nodeId: "n1", tool: "write_file", args, deferred: false };
    const checkOpts = { registry: reg, projectRoot: proj, stateDir, db: db2, runId: runId2 };
    const planVerdict = check("write_file", args, { ...checkOpts, mode: "plan" });
    expect(planVerdict.verdict).toBe("deny");
    denyPendingAsk(db2, runId2, pending as any, { mode: "plan", projectRoot: proj, registry: reg, stateDir });
    const buildVerdict = check("write_file", args, { ...checkOpts, mode: "build" });
    expect({
      planVerdict: planVerdict.verdict,
      buildVerdict: buildVerdict.verdict,
      reason: buildVerdict.verdict === "deny" ? buildVerdict.reason : null,
    }).toEqual({
      planVerdict: "deny",
      buildVerdict: "deny",
      reason: "denied earlier in this run with the same arguments",
    });
    db2.close();
  } finally {
    cleanup();
  }
});
