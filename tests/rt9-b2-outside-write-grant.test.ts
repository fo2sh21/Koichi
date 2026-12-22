import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { activeGrants, argHash, recordGrant } from "../src/gateway/grants.ts";
import type { ProjectGrants } from "../src/gateway/policy.ts";
import { DEFAULT_TABLE, mergePermissions } from "../src/gateway/permissions/index.ts";
import { denyPendingAsk, grantForResume, grantPendingRunScope, pendingGrantKey } from "../src/graph/engine/resume-grants.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

function setup() {
  const base = mkdtempSync(join(tmpdir(), "rt9-b2-"));
  const stateDir = join(base, "state");
  const proj = join(base, "proj");
  const scratch = join(base, "scratch");
  const extra = join(base, "extra");
  const prevCfg = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_USER_CONFIG = join(stateDir, "config.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(proj, { recursive: true });
  mkdirSync(scratch, { recursive: true });
  mkdirSync(extra, { recursive: true });
  writeFileSync(join(proj, "inside.txt"), "one\n", "utf8");
  writeFileSync(join(scratch, "existing.txt"), "old\n", "utf8");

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
  return { base, stateDir, proj, scratch, extra, db, runId, reg, cleanup };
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

test("rt9 #413: a bare run grant asks for outside-root file edits, a policy grant allows them", () => {
  const { proj, scratch, stateDir, db, runId, reg, cleanup } = setup();
  try {
    const base = {
      mode: "build" as const,
      projectRoot: proj,
      stateDir,
      registry: reg,
      outsideRootPolicy: { allowedRoots: [scratch] },
    };
    const writeArgs = { path: join(scratch, "new.txt"), content: "x" };
    const editArgs = { path: join(scratch, "existing.txt"), old_string: "old", new_string: "new" };
    const sha = "a".repeat(64);
    const policy: ProjectGrants = {
      sha256: sha,
      grants: [
        { tool: "write_file", grantKey: "write_file" },
        { tool: "edit_file", grantKey: "edit_file" },
      ],
    };
    const cases = [
      ["run write_file", check("write_file", writeArgs, { ...base, db, runId }), writeArgs.path],
      ["run edit_file", check("edit_file", editArgs, { ...base, db, runId }), editArgs.path],
    ] as const;
    for (const [label, verdict, path] of cases) {
      expect({
        label,
        verdict: verdict.verdict,
        reason: verdict.verdict === "ask" ? verdict.reason : null,
        outsideWrite: verdict.classification?.outsideWrite,
      }).toEqual({
        label,
        verdict: "ask",
        reason: `outside-root write requires approval: ${path} is outside the project root`,
        outsideWrite: true,
      });
    }
    for (const [index, [tool, args]] of ([["write_file", writeArgs], ["edit_file", editArgs]] as const).entries()) {
      const verdict = check(tool, args, { ...base, db, runId, projectGrants: policy });
      expect({ tool, verdict: verdict.verdict, policyGrant: verdict.policyGrant }).toEqual({
        tool,
        verdict: "allow",
        policyGrant: { sha256: sha, index },
      });
    }
  } finally {
    cleanup();
  }
});

test("rt9 #413: an exact-argument grant allows only that call", () => {
  const { proj, scratch, stateDir, db, runId, reg, cleanup } = setup();
  try {
    const base = {
      mode: "build" as const,
      projectRoot: proj,
      stateDir,
      registry: reg,
      outsideRootPolicy: { allowedRoots: [scratch] },
    };
    const allowed = { path: join(scratch, "exact.txt"), content: "one" };
    const other = { path: join(scratch, "exact.txt"), content: "two" };
    const sha = "b".repeat(64);
    const policy: ProjectGrants = {
      sha256: sha,
      grants: [{ tool: "write_file", grantKey: "write_file", argHash: argHash("write_file", allowed) }],
    };
    expect(check("write_file", allowed, { ...base, projectGrants: policy })).toMatchObject({
      verdict: "allow",
      policyGrant: { sha256: sha, index: 0 },
    });
    expect(check("write_file", other, { ...base, projectGrants: policy }).verdict).toBe("ask");

    const db2 = openLog(":memory:");
    const runId2 = "rt9-b2-exact";
    try {
      startRun(db2, runId2);
      const exact = recordGrant(
        db2,
        runId2,
        {
          scope: "run",
          tool: "write_file",
          grantKey: "write_file",
          argHash: argHash("write_file", allowed),
          taint: false,
          registryVersion: reg.version,
        },
        "user",
      );
      const allowedRun = check("write_file", allowed, { ...base, db: db2, runId: runId2 });
      expect(allowedRun.verdict).toBe("allow");
      expect(allowedRun.grantEventId).toBe(exact.id);
      expect(check("write_file", other, { ...base, db: db2, runId: runId2 }).verdict).toBe("ask");
    } finally {
      db2.close();
    }
  } finally {
    cleanup();
  }
});

test("rt9 #413: bare run and policy grants allow project and extra-root writes when permissions ask", () => {
  const { proj, scratch, extra, stateDir, db, runId, reg, cleanup } = setup();
  try {
    const permissions = mergePermissions(DEFAULT_TABLE, { build: { writeProject: "ask" } }, undefined);
    const base = { mode: "build" as const, projectRoot: proj, stateDir, registry: reg, permissions };
    const inside = { path: join(proj, "new.txt"), content: "p" };
    const extraArgs = { path: join(extra, "new.txt"), content: "e" };
    const sha = "c".repeat(64);
    const policy: ProjectGrants = {
      sha256: sha,
      grants: [{ tool: "write_file", grantKey: "write_file" }],
    };
    const extraBase = { ...base, outsideRootPolicy: { allowedRoots: [scratch], projectRoots: [extra] } };

    for (const [label, args, opts] of [
      ["run inside", inside, { ...base, db, runId }],
      ["policy inside", inside, { ...base, projectGrants: policy }],
      ["run extra", extraArgs, { ...extraBase, db, runId }],
      ["policy extra", extraArgs, { ...extraBase, projectGrants: policy }],
    ] as const) {
      const verdict = check("write_file", args, opts);
      expect({
        label,
        verdict: verdict.verdict,
        outsideWrite: verdict.classification?.outsideWrite,
        runGrant: typeof verdict.grantEventId === "number",
        policyGrant: verdict.policyGrant,
      }).toEqual({
        label,
        verdict: "allow",
        outsideWrite: false,
        runGrant: label.startsWith("run"),
        policyGrant: label.startsWith("policy") ? { sha256: sha, index: 0 } : undefined,
      });
    }
  } finally {
    cleanup();
  }
});

test("rt9 #413: answering a pending outside-root write with a run grant runs it and asks again for a different write", async () => {
  const { proj, scratch, stateDir, reg, cleanup } = setup();
  const db = openLog(":memory:");
  const runId = "rt9-b2-resume";
  try {
    const manifest: GraphManifestSpec = {
      id: "rt9-b2-resume-loop",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "loop-1",
      planEnvelope: { allowedTools: ["write_file"], maxEffectClass: "persistent_effect", allowOutsideRoot: true },
      nodes: [
        {
          id: "loop-1",
          kind: "loop",
          declaredEffectClass: "file_write",
          maxIterations: 10,
          terminationCondition: { op: "eq", path: "done", value: true },
        },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "loop-1", to: "stop-1" }],
    };
    const a = { path: join(scratch, "a.txt"), content: "a" };
    const b = { path: join(scratch, "b.txt"), content: "b" };
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "w1", name: "write_file", args: a }] }),
      stubTurn({ calls: [{ id: "w2", name: "write_file", args: b }] }),
      stubTurn({ text: "done" }),
    ]);
    const common = {
      mode: "build" as const,
      projectRoot: proj,
      outsideRootPolicy: { allowedRoots: [scratch] },
      stateDir,
      provider,
      registry: reg,
    };
    const paused = await runGraph(db, runId, manifest, common);
    expect(paused.status).toBe("paused");
    expect(paused.pauseReason).toBe("awaiting-ask");

    const resumed = await resumeGraph(db, runId, { ...common, humanApprovalId: "a1", grantScope: "run" });
    expect(resumed.status).toBe("paused");
    expect(readFileSync(join(scratch, "a.txt"), "utf8")).toBe("a");
    expect(existsSync(join(scratch, "b.txt"))).toBe(false);
    const grants = readRun(db, runId).filter((e) => e.kind === "grant.recorded");
    expect(grants).toHaveLength(1);
    const recorded = JSON.parse(grants[0]!.payload) as Record<string, unknown>;
    expect(recorded).toMatchObject({
      scope: "run",
      tool: "write_file",
      grantKey: "write_file",
    });
    expect("argHash" in recorded).toBe(false);
  } finally {
    db.close();
    cleanup();
  }
});

test("rt9 #413: auto mode and always-allow still do not ask for outside-root writes", () => {
  const { proj, scratch, stateDir, reg, cleanup } = setup();
  try {
    const args = { path: join(scratch, "auto.txt"), content: "auto" };
    const base = {
      mode: "build" as const,
      projectRoot: proj,
      stateDir,
      registry: reg,
      outsideRootPolicy: { allowedRoots: [scratch] },
    };
    const auto = check("write_file", args, { ...base, autoTier: true });
    const always = check("write_file", args, { ...base, alwaysAllow: true });
    expect({
      auto: auto.verdict,
      autoApprovedBy: auto.autoApprovedBy,
      always: always.verdict,
      alwaysAskScope: always.askScope,
    }).toEqual({
      auto: "allow",
      autoApprovedBy: "auto-tier",
      always: "allow",
      alwaysAskScope: undefined,
    });
  } finally {
    cleanup();
  }
});
