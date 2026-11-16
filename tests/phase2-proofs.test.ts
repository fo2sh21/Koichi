import { afterAll, describe, test, expect } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendEvent,
  budgetWindowStatus,
  openLog,
  readRun,
  rebuildProjections,
  setRunStatus,
  startRun,
  sweepOrphans,
} from "../src/core/event-log.ts";
import {
  acquireWorkspaceLease,
  capturePauseSnapshot,
  releaseWorkspaceLease,
  verifyPauseSnapshotOnResume,
  verifyWritePathFence,
  WorkspaceLeaseConflictError,
} from "../src/core/lease.ts";
import { createCheckpoint, rollbackToCheckpoint, type CheckpointManifest, type NodeCompensatorFn } from "../src/core/checkpoints.ts";
import { acquireRunProcessLock, readManifest, writeManifest } from "../src/core/state-dir.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { evaluatePlanGate, verifyStaticMaxSurface } from "../src/graph/gate.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { auditRun, auditToolsTierMatrix, runCli } from "../src/runtime/cli.ts";
import { ALWAYS_ASK_EFFECT_CLASSES } from "../src/tools/contracts.ts";
import { tools } from "../src/tools/registry.ts";

function scratch(name: string): { root: string; ext: string; stateDir: string; dbPath: string } {
  const base = join(tmpdir(), `lma-p2-proof-${process.pid}-${name}-${Date.now()}`);
  __scratchDirs.push(base);
  rmSync(base, { recursive: true, force: true });
  const root = join(base, "proj");
  const ext = join(base, "ext");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(ext, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, ext, stateDir, dbPath: join(base, "runs.db") };
}

describe("P2.5 & 37 §22.6–§22.8 Proof Suite", () => {
  test("PlanGate approval-skip guard, live registry parity check, and dynamic ReAct envelope amendment re-gate", async () => {
    const { root, stateDir } = scratch("plangate");
    const db = openLog(":memory:");

    // 1. Direct transition proposed -> paused -> running WITHOUT approval must throw illegal transition
    startRun(db, "unapproved-skip");
    setRunStatus(db, "unapproved-skip", "paused", "kernel");
    expect(() => setRunStatus(db, "unapproved-skip", "running", "kernel")).toThrow(/illegal transition/);

    // 2. Plan with always-ask effect class pauses at awaiting-plan-approval; live registry change invalidates on resume
    const manifest: GraphManifestSpec = {
      id: "plan-1",
      version: "1.0.0",
      tier: "plan",
      entryNodeId: "r-1",
      planEnvelope: {
        allowedTools: ["read_file"],
        maxEffectClass: "read",
        allowOutsideRoot: false,
      },
      nodes: [
        { id: "r-1", kind: "reason", declaredEffectClass: "self_config" },
        { id: "s-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "r-1", to: "s-1" }],
    };

    const p1 = await runGraph(db, "reg-inv-run", manifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
    });
    expect(p1.status).toBe("paused");
    expect(p1.pauseReason).toBe("awaiting-plan-approval");

    // Mutate verifierHooks at resume time -> triggers registry_invalidated!
    const hooks = new Map([["new_hook", () => ({ passed: true })]]);
    const rInv = await resumeGraph(db, "reg-inv-run", {
      mode: "build",
      projectRoot: root,
      stateDir,
      approvePlan: true,
      verifierHooks: hooks,
    });
    expect(rInv.status).toBe("failed");
    expect(rInv.reason).toBe("registry_invalidated");

    // 3. Dynamic ReAct proposal outside planEnvelope pauses at awaiting-amendment, then succeeds after approveAmendment
    const envManifest: GraphManifestSpec = {
      id: "env-re-gate",
      version: "1.0.0",
      tier: "plan",
      entryNodeId: "r-1",
      planEnvelope: {
        allowedTools: ["read_file"],
        maxEffectClass: "file_write",
        allowOutsideRoot: false,
      },
      nodes: [
        { id: "r-1", kind: "reason", declaredEffectClass: "file_write" },
        { id: "v-1", kind: "verify", verifier: { verifierKind: "file_hash", path: "amended.txt" } },
        { id: "s-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "r-1", to: "v-1" },
        { from: "v-1", to: "s-1", when: "pass" },
      ],
    };

    const pEnv = await runGraph(db, "amend-run", envManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      modelHandler: async () => ({
        proposals: [{ tool: "write_file", args: { path: "amended.txt", content: "via-amendment" } }],
        stopReason: "completed",
      }),
    });
    expect(pEnv.status).toBe("paused");
    expect(pEnv.pauseReason).toBe("awaiting-amendment");

    // Attempt to transition paused -> running without plan.amendment_approved must throw!
    expect(() => {
      setRunStatus(db, "amend-run", "running", "user");
    }).toThrow(/awaiting-amendment requires plan\.amendment_approved/);

    const rEnv = await resumeGraph(db, "amend-run", {
      mode: "build",
      projectRoot: root,
      stateDir,
      approveAmendment: true,
      modelHandler: async () => ({ stopReason: "completed" }),
    });
    expect(rEnv.status).toBe("succeeded");
    expect(readFileSync(join(root, "amended.txt"), "utf8")).toBe("via-amendment");
  });

  test("sweepOrphans skips paused & live-locked runs, and emits deduplicated unconfirmed_effect before interrupted", () => {
    const { stateDir } = scratch("sweep");
    const db = openLog(":memory:");

    // 1. Paused run is never swept
    startRun(db, "paused-run");
    setRunStatus(db, "paused-run", "paused", "kernel");

    // 2. Orphaned run with open effect-bearing tool.approved gets unconfirmed_effect + interrupted
    startRun(db, "crashed-write");
    setRunStatus(db, "crashed-write", "approved", "kernel");
    setRunStatus(db, "crashed-write", "running", "kernel");
    const prop = appendEvent(
      db,
      "crashed-write",
      "tool.proposed",
      { tool: "write_file", args: { path: "x.txt", content: "1" } },
      { actor: "model" },
    );
    const app = appendEvent(
      db,
      "crashed-write",
      "tool.approved",
      { proposalId: prop.id, tool: "write_file", tier: "write", effectClass: "file_write" },
      { parentId: prop.id, actor: "kernel" },
    );

    const swept = sweepOrphans(db, undefined, { stateDir });
    expect(swept).toEqual(["crashed-write"]);

    const pausedStatus = db.query("SELECT status FROM runs WHERE id = 'paused-run'").get() as { status: string };
    expect(pausedStatus.status).toBe("paused");

    const crashedEvents = readRun(db, "crashed-write");
    const unconf = crashedEvents.find((e) => e.kind === "unconfirmed_effect");
    expect(unconf).toBeDefined();
    expect(unconf!.parent_id).toBe(app.id);
    expect(crashedEvents[crashedEvents.length - 1].kind).toBe("run.status");
    expect(JSON.parse(crashedEvents[crashedEvents.length - 1].payload)).toEqual({ status: "interrupted" });
  });

  test("WorkspaceLease overlap rejection, stale takeover tombstone, dual write-path fence, and pause.snapshot drift detection", async () => {
    const { root, stateDir } = scratch("lease");
    const subDir = join(root, "sub");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(root, "tracked.txt"), "original");

    const db = openLog(":memory:");
    startRun(db, "run-a");
    setRunStatus(db, "run-a", "approved", "kernel");
    setRunStatus(db, "run-a", "running", "kernel");

    startRun(db, "run-b");
    setRunStatus(db, "run-b", "approved", "kernel");
    setRunStatus(db, "run-b", "running", "kernel");

    const leaseA = acquireWorkspaceLease(db, "run-a", [root], { stateDir });

    // Overlapping lease on child directory from run-b must fail while run-a holds it
    expect(() => acquireWorkspaceLease(db, "run-b", [subDir], { stateDir })).toThrow(/workspace lease conflict/);

    // Forced stale takeover by run-b writes tombstone over run-a's lockfile and logs lease.taken
    const leaseB = acquireWorkspaceLease(db, "run-b", [subDir], { stateDir, forceStaleTakeover: true });

    // Now run-a's write-path fence must fail closed with lease_superseded and emit unconfirmed_effect + lease.lost
    const propA = appendEvent(db, "run-a", "tool.proposed", { tool: "write_file" }, { actor: "model" });
    const appA = appendEvent(
      db,
      "run-a",
      "tool.approved",
      { proposalId: propA.id, tool: "write_file", tier: "write", effectClass: "file_write" },
      { parentId: propA.id, actor: "kernel" },
    );
    const fenceRes = verifyWritePathFence(db, "run-a", leaseA, appA.id, propA.id);
    expect(fenceRes.ok).toBe(false);

    const runAEvents = readRun(db, "run-a");
    expect(runAEvents.some((e) => e.kind === "unconfirmed_effect")).toBe(true);
    expect(runAEvents.some((e) => e.kind === "lease.lost")).toBe(true);
    const runARow = db.query("SELECT status FROM runs WHERE id = 'run-a'").get() as { status: string };
    expect(runARow.status).toBe("failed");

    releaseWorkspaceLease(db, "run-b", leaseB);

    // Pause snapshot drift test: capture snapshot while paused, mutate file externally, verify drift keeps status='paused' without overwriting pauseSnapshotRef until ackDrift=true
    startRun(db, "run-drift");
    setRunStatus(db, "run-drift", "approved", "kernel");
    setRunStatus(db, "run-drift", "paused", "kernel");
    const snap1 = capturePauseSnapshot(db, "run-drift", [join(root, "tracked.txt")], stateDir);

    writeFileSync(join(root, "tracked.txt"), "external-edit");
    const checkNoAck = verifyPauseSnapshotOnResume(db, "run-drift", stateDir, { ackDrift: false });
    expect(checkNoAck.ok).toBe(false);
    const driftEvents = readRun(db, "run-drift");
    expect(driftEvents.some((e) => e.kind === "pause.drift_detected")).toBe(true);

    // Second check without ackDrift still detects drift (prove pauseSnapshotRef was NOT overwritten!)
    const checkNoAck2 = verifyPauseSnapshotOnResume(db, "run-drift", stateDir, { ackDrift: false });
    expect(checkNoAck2.ok).toBe(false);

    // Now acknowledge drift with ackDrift: true -> logs ask.resolved and updates snapshot cleanly
    const checkWithAck = verifyPauseSnapshotOnResume(db, "run-drift", stateDir, { ackDrift: true });
    expect(checkWithAck.ok).toBe(true);
    if (checkWithAck.ok) {
      expect(checkWithAck.pauseSnapshotRef).not.toBe(snap1.pauseSnapshotRef);
    }
  });

  test("VerifyNode per-effect completion integrity, file_write supersession, post-verification mutation invalidation, and interactive vs auto unverified policy", async () => {
    const { root, stateDir } = scratch("verifier");
    const db = openLog(":memory:");

    // 1a. Unattended auto tier fails StopNode(succeeded) immediately with unverified_effect
    const unverifiedAutoManifest: GraphManifestSpec = {
      id: "unver-auto",
      version: "1.0.0",
      tier: "auto",
      entryNodeId: "w1",
      nodes: [
        { id: "w1", kind: "act", tool: "write_file", args: { path: "u-auto.txt", content: "unverified" } },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "w1", to: "s1" }],
    };
    const uAutoOut = await runGraph(db, "unver-auto-run", unverifiedAutoManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
    });
    expect(uAutoOut.status).toBe("failed");
    expect(uAutoOut.reason).toBe("unverified_effect");

    // 1b. Interactive tier pauses awaiting-ask at StopNode(succeeded) with unverified effect, and can reject or acknowledge
    const unverifiedManifest: GraphManifestSpec = {
      id: "unver",
      version: "1.0.0",
      entryNodeId: "w1",
      nodes: [
        { id: "w1", kind: "act", tool: "write_file", args: { path: "u.txt", content: "unverified" } },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "w1", to: "s1" }],
    };
    const uOut = await runGraph(db, "unver-run", unverifiedManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
    });
    expect(uOut.status).toBe("paused");
    expect(uOut.pauseReason).toBe("awaiting-ask");
    expect(uOut.unverifiedEventIds?.length).toBe(1);
    const uRejectOut = await resumeGraph(db, "unver-run", {
      mode: "build",
      projectRoot: root,
      stateDir,
      rejectUnverified: true,
    });
    expect(uRejectOut.status).toBe("failed");
    expect(uRejectOut.reason).toBe("unverified_effect");

    // 2. Multi-edit supersession: w1 writes a.txt ("v1"), w2 overwrites a.txt ("v2"), VerifyNode verifies final state -> both satisfied!
    const supManifest: GraphManifestSpec = {
      id: "sup",
      version: "1.0.0",
      entryNodeId: "w1",
      nodes: [
        { id: "w1", kind: "act", tool: "write_file", args: { path: "a.txt", content: "v1" } },
        { id: "w2", kind: "act", tool: "write_file", args: { path: "a.txt", content: "v2" } },
        { id: "v2", kind: "verify", verifier: { verifierKind: "file_hash", path: "a.txt" } },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "w1", to: "w2" },
        { from: "w2", to: "v2" },
        { from: "v2", to: "s1", when: "pass" },
      ],
    };
    const supOut = await runGraph(db, "sup-run", supManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
    });
    expect(supOut.status).toBe("succeeded");

    // 3. Post-verification mutation invalidates earlier verifier.passed: auto fails, interactive pauses for ack -> succeeds cleanly on ack!
    const invAutoManifest: GraphManifestSpec = {
      id: "inv-auto",
      version: "1.0.0",
      tier: "auto",
      entryNodeId: "w1",
      nodes: [
        { id: "w1", kind: "act", tool: "write_file", args: { path: "b-auto.txt", content: "v1" } },
        { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", path: "b-auto.txt" } },
        { id: "w2", kind: "act", tool: "write_file", args: { path: "b-auto.txt", content: "v2-unverified" } },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "w1", to: "v1" },
        { from: "v1", to: "w2", when: "pass" },
        { from: "w2", to: "s1" },
      ],
    };
    const invAutoOut = await runGraph(db, "inv-auto-run", invAutoManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
    });
    expect(invAutoOut.status).toBe("failed");
    expect(invAutoOut.reason).toBe("unverified_effect");

    const invManifest: GraphManifestSpec = {
      id: "inv",
      version: "1.0.0",
      entryNodeId: "w1",
      nodes: [
        { id: "w1", kind: "act", tool: "write_file", args: { path: "b.txt", content: "v1" } },
        { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", path: "b.txt" } },
        { id: "w2", kind: "act", tool: "write_file", args: { path: "b.txt", content: "v2-unverified" } },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "w1", to: "v1" },
        { from: "v1", to: "w2", when: "pass" },
        { from: "w2", to: "s1" },
      ],
    };
    const invOut = await runGraph(db, "inv-run", invManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
    });
    expect(invOut.status).toBe("paused");
    expect(invOut.pauseReason).toBe("awaiting-ask");
    const invAck = await resumeGraph(db, "inv-run", {
      mode: "build",
      projectRoot: root,
      stateDir,
      humanApprovalId: "ack-inv-effect",
    });
    expect(invAck.status).toBe("succeeded");
  });

  test("Non-git Checkpoint & Chronological Overlay Rollback (existedBefore false->true, createdDirs cleanup, drift refusal)", async () => {
    const { root, stateDir } = scratch("ckpt");
    writeFileSync(join(root, "base.txt"), "baseline-content");

    const db = openLog(":memory:");
    // Run creates checkpoint C1, then:
    // - modifies base.txt -> "edit-1" -> "edit-2"
    // - creates newSub/created.txt (existedBefore: false -> then overwritten to "created-v2")
    const manifest: GraphManifestSpec = {
      id: "ckpt-graph",
      version: "1.0.0",
      entryNodeId: "c1",
      nodes: [
        { id: "c1", kind: "checkpoint", label: "before-edits" },
        { id: "w1", kind: "act", tool: "write_file", args: { path: "base.txt", content: "edit-1" } },
        { id: "w2", kind: "act", tool: "write_file", args: { path: "base.txt", content: "edit-2" } },
        { id: "w3", kind: "act", tool: "write_file", args: { path: "newSub/created.txt", content: "created-v1" } },
        { id: "w4", kind: "act", tool: "write_file", args: { path: "newSub/created.txt", content: "created-v2" } },
        { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", path: "base.txt" } },
        { id: "v2", kind: "verify", verifier: { verifierKind: "file_hash", path: "newSub/created.txt" } },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "c1", to: "w1" },
        { from: "w1", to: "w2" },
        { from: "w2", to: "w3" },
        { from: "w3", to: "w4" },
        { from: "w4", to: "v1" },
        { from: "v1", to: "v2", when: "pass" },
        { from: "v2", to: "s1", when: "pass" },
      ],
    };

    const out = await runGraph(db, "ckpt-run", manifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
    });
    expect(out.status).toBe("succeeded");
    const ckptId = out.state.lastCheckpointId as number;
    expect(typeof ckptId).toBe("number");
    expect(readFileSync(join(root, "base.txt"), "utf8")).toBe("edit-2");
    expect(readFileSync(join(root, "newSub", "created.txt"), "utf8")).toBe("created-v2");

    // 1. Place an untracked external file inside newSub -> rollback must refuse cleanly with rollback.blocked!
    const untrackedFile = join(root, "newSub", "untracked.txt");
    writeFileSync(untrackedFile, "user-file");
    const blockedRes = await rollbackToCheckpoint(db, "ckpt-run", ckptId, {
      projectRoot: root,
      stateDir,
    });
    expect(blockedRes.ok).toBe(false);
    expect(blockedRes.blocked).toBe(true);
    expect(blockedRes.reason).toContain("untracked entry");

    // Remove the untracked file and run rollback again -> restores base.txt to "baseline-content", unlinks newSub/created.txt, and removes empty newSub directory!
    rmSync(untrackedFile);
    const okRes = await rollbackToCheckpoint(db, "ckpt-run", ckptId, {
      projectRoot: root,
      stateDir,
    });
    expect(okRes.ok).toBe(true);
    expect(readFileSync(join(root, "base.txt"), "utf8")).toBe("baseline-content");
    expect(existsSync(join(root, "newSub", "created.txt"))).toBe(false);
    expect(existsSync(join(root, "newSub"))).toBe(false);
  });

  test("Pause-never-kill budgets (80% budget.watch -> 1 wrap-up turn -> budget_threshold pause -> fresh-window resume) and repeated_call breaker", async () => {
    const { root, stateDir, dbPath } = scratch("budgets-and-cli");
    writeFileSync(join(root, "hello.txt"), "world");

    const db = openLog(dbPath);
    let turnCount = 0;

    const loopManifest: GraphManifestSpec = {
      id: "budget-loop",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "loop-b",
      nodes: [
        {
          id: "loop-b",
          kind: "loop",
          declaredEffectClass: "read",
          maxIterations: 10,
          terminationCondition: { op: "eq", path: "done", value: true },
        },
        { id: "stop-b", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "loop-b", to: "stop-b" }],
    };

    // With maxSteps = 5:
    // Math.ceil(0.8 * 5) = 4.
    // After 4 model turns, budget.watch is emitted before turn 5 (1 wrap-up turn remaining).
    // After turn 5 completes without finishing, run pauses with budget_threshold!
    const pOut = await runGraph(db, "b-run", loopManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      maxSteps: 5,
      modelHandler: async (inp) => {
        turnCount++;
        return {
          proposals: [{ tool: "read_file", args: { path: "hello.txt" } }],
          stopReason: "continue",
          tokensIn: 10,
          tokensOut: 5,
          estimatedCostUsd: 0.001,
        };
      },
      repeatedCallWarn: 99,
      repeatedCallPause: 99,
    });

    expect(pOut.status).toBe("paused");
    expect(pOut.pauseReason).toBe("budget_threshold");
    expect(turnCount).toBe(5);
    expect(pOut.events.some((e) => e.kind === "budget.watch")).toBe(true);
    expect(pOut.events.some((e) => e.kind === "budget.exceeded")).toBe(true);

    // Resume with grantSteps: 3 -> fresh window counter allows finishing cleanly on the next turn!
    const rOut = await resumeGraph(db, "b-run", {
      mode: "build",
      projectRoot: root,
      stateDir,
      budgetGrant: { grantSteps: 3 },
      modelHandler: async () => {
        turnCount++;
        return {
          finalAnswer: "Completed after budget grant",
          stopReason: "completed",
          tokensIn: 10,
          tokensOut: 5,
          estimatedCostUsd: 0.001,
        };
      },
    });
    expect(rOut.status).toBe("succeeded");
    expect(turnCount).toBe(6);

    const rebuilt = rebuildProjections(db, "b-run");
    expect(rebuilt.steps).toBe(6);
    expect(rebuilt.tokens).toBe(90);

    // Verify CLI replay and audit on the persisted SQLite DB
    db.close();
    const replayCli = await runCli(["replay", "b-run", "--db", dbPath, "--state-dir", stateDir]);
    expect(replayCli.exitCode).toBe(0);
    expect((replayCli.output as { steps: number }).steps).toBe(6);

    const auditCli = await runCli(["audit", "b-run", "--db", dbPath, "--state-dir", stateDir]);
    expect(auditCli.exitCode).toBe(0);
    expect((auditCli.output as { ok: boolean }).ok).toBe(true);
  });

  test("Repeated-call breaker catches identical calls and 2-step oscillating cycles (stripping mtimeMs)", async () => {
    const { root, stateDir } = scratch("breakers");
    writeFileSync(join(root, "a.txt"), "aaa");
    writeFileSync(join(root, "b.txt"), "bbb");

    const db = openLog(":memory:");
    let step = 0;
    const oscManifest: GraphManifestSpec = {
      id: "osc-loop",
      version: "1.0.0",
      tier: "auto",
      entryNodeId: "loop-o",
      nodes: [
        {
          id: "loop-o",
          kind: "loop",
          declaredEffectClass: "read",
          maxIterations: 20,
          terminationCondition: { op: "eq", path: "done", value: true },
        },
      ],
      edges: [],
    };

    // Oscillate A, B, A, B, A, B in an 'auto' run -> repeated_call breaker terminates run as failed(reason=repeated_call)
    const out = await runGraph(db, "osc-run", oscManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      repeatedCallWarn: 2,
      repeatedCallPause: 3,
      modelHandler: async () => {
        step++;
        const target = step % 2 === 1 ? "a.txt" : "b.txt";
        return {
          proposals: [{ tool: "read_file", args: { path: target } }],
          stopReason: "continue",
        };
      },
    });

    expect(out.status).toBe("failed");
    expect(out.reason).toBe("repeated_call");
    expect(out.events.some((e) => e.kind === "loop.warn")).toBe(true);
  });

  test("Post-rollback writes enforce VerifyNode completion integrity & max_files, AskNode requires answer, and auto tier blocks self_config", async () => {
    const { root, stateDir } = scratch("post-rb-integrity");
    const db = openLog(":memory:");

    // 1. Create checkpoint, write f1.txt, rollback to checkpoint, then write f2.txt without VerifyNode -> MUST fail with unverified_effect!
    const ckptManifest: GraphManifestSpec = {
      id: "rb-first",
      version: "1.0.0",
      entryNodeId: "c1",
      nodes: [
        { id: "c1", kind: "checkpoint", label: "c1" },
        { id: "w1", kind: "act", tool: "write_file", args: { path: "f1.txt", content: "v1" } },
        { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", path: "f1.txt" } },
        { id: "ask1", kind: "ask", question: "pause-here" },
        { id: "w2", kind: "act", tool: "write_file", args: { path: "f2.txt", content: "v2-unverified" } },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "c1", to: "w1" },
        { from: "w1", to: "v1" },
        { from: "v1", to: "ask1", when: "pass" },
        { from: "ask1", to: "w2" },
        { from: "w2", to: "s1" },
      ],
    };

    const pOut = await runGraph(db, "rb-run", ckptManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
    });
    expect(pOut.status).toBe("paused");
    expect(pOut.pauseReason).toBe("awaiting-ask");

    // Resume AskNode WITHOUT answer or humanApprovalId must throw!
    expect(
      resumeGraph(db, "rb-run", {
        mode: "build",
        projectRoot: root,
        stateDir,
      }),
    ).rejects.toThrow(/AskNode/);

    // Rollback to checkpoint 1 while paused, then resume with answer -> w2 writes f2.txt unverified -> must fail with unverified_effect!
    const rbRes = await rollbackToCheckpoint(db, "rb-run", 1, { projectRoot: root, stateDir });
    expect(rbRes.ok).toBe(true);
    expect(existsSync(join(root, "f1.txt"))).toBe(false);

    // Refresh pause snapshot after rollback (using ackDrift: true on resume) -> w2 writes f2.txt unverified -> pauses awaiting-ask then rejects to unverified_effect
    const pausedUnver = await resumeGraph(db, "rb-run", {
      mode: "build",
      projectRoot: root,
      stateDir,
      ackDrift: true,
      answer: "proceed",
    });
    expect(pausedUnver.status).toBe("paused");
    expect(pausedUnver.pauseReason).toBe("awaiting-ask");
    const finOut = await resumeGraph(db, "rb-run", {
      mode: "build",
      projectRoot: root,
      stateDir,
      rejectUnverified: true,
    });
    expect(finOut.status).toBe("failed");
    expect(finOut.reason).toBe("unverified_effect");

    // 2. Unattended auto tier with self_config (.git/hooks/pre-commit) fails immediately with self_config_blocked
    const autoSelfConfig: GraphManifestSpec = {
      id: "auto-sc",
      version: "1.0.0",
      tier: "auto",
      entryNodeId: "w-hook",
      nodes: [
        {
          id: "w-hook",
          kind: "act",
          tool: "write_file",
          declaredEffectClass: "self_config",
          args: { path: ".git/hooks/pre-commit", content: "#!/bin/sh\necho hi\n" },
        },
      ],
      edges: [],
    };
    const scOut = await runGraph(db, "auto-sc-run", autoSelfConfig, {
      mode: "build",
      projectRoot: root,
      stateDir,
    });
    expect(scOut.status).toBe("failed");
    expect(scOut.reason).toBe("self_config_blocked");
  });

  test("Single-turn maxSteps:1 succeeds without spurious pause, and LoopNode bodyNodes resume runs trailing VerifyNode", async () => {
    const { root, stateDir } = scratch("loop-body-resume");
    const outsideDir = scratch("loop-body-outside").root;
    const outsideFile = join(outsideDir, "ext.txt");
    const db = openLog(":memory:");

    // 1. ReasonNode -> VerifyNode -> StopNode with maxSteps: 1
    const oneStepManifest: GraphManifestSpec = {
      id: "one-step-dag",
      version: "1.0.0",
      entryNodeId: "r1",
      nodes: [
        { id: "r1", kind: "reason", declaredEffectClass: "file_write" },
        { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", path: "done.txt" } },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "r1", to: "v1" },
        { from: "v1", to: "s1", when: "pass" },
      ],
    };

    const oneOut = await runGraph(db, "one-step-run", oneStepManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      maxSteps: 1,
      modelHandler: async () => ({
        text: "write done.txt",
        usage: { inputTokens: 5, outputTokens: 5 },
        proposals: [{ tool: "write_file", args: { path: "done.txt", content: "ok" } }],
        stopReason: "completed",
      }),
    });
    expect(oneOut.status).toBe("succeeded");

    // 2. LoopNode with bodyNodes: [ReasonNode -> VerifyNode] where ReasonNode proposes an outside-root write AND sets stopReason: "completed".
    // Resuming the outside-root ask must execute VerifyNode inside the loop body before LoopNode terminates!
    const loopBodyManifest: GraphManifestSpec = {
      id: "loop-body-resume",
      version: "1.0.0",
      entryNodeId: "l1",
      nodes: [
        {
          id: "l1",
          kind: "loop",
          declaredEffectClass: "file_write",
          maxIterations: 2,
          terminationCondition: { op: "eq", path: "done", value: true },
          bodyEntryNodeId: "b-reason",
          bodyNodes: [
            { id: "b-reason", kind: "reason", declaredEffectClass: "file_write" },
            { id: "b-verify", kind: "verify", verifier: { verifierKind: "file_hash", path: outsideFile } },
          ],
          bodyEdges: [{ from: "b-reason", to: "b-verify" }],
        },
        { id: "s-end", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "l1", to: "s-end" }],
    };

    const pLoop = await runGraph(db, "loop-body-run", loopBodyManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      outsideRootPolicy: { allowedRoots: [outsideDir] },
      maxSteps: 1,
      modelHandler: async () => ({
        text: "write outside file and complete",
        usage: { inputTokens: 5, outputTokens: 5 },
        proposals: [{ tool: "write_file", args: { path: outsideFile, content: "verified-after-resume" } }],
        stopReason: "completed",
      }),
    });
    expect(pLoop.status).toBe("paused");
    expect(pLoop.pauseReason).toBe("awaiting-amendment");

    const rLoop = await resumeGraph(db, "loop-body-run", {
      mode: "build",
      projectRoot: root,
      stateDir,
      outsideRootPolicy: { allowedRoots: [outsideDir] },
      approveAmendment: true,
      humanApprovalId: "approve-outside-body",
    });
    expect(rLoop.status).toBe("succeeded");
    expect(readFileSync(outsideFile, "utf8")).toBe("verified-after-resume");
    expect(rLoop.events.some((e) => e.kind === "verifier.passed")).toBe(true);
  });

  test("Item 1: All 5 ALWAYS_ASK_EFFECT_CLASSES and irreversible PlanGate always ask even under alwaysAllow, while auto blocks self_config/persistent", async () => {
    const { root, stateDir } = scratch("all-always-ask");
    const db = openLog(":memory:");
    const alwaysAskClasses = Array.from(ALWAYS_ASK_EFFECT_CLASSES);
    expect(alwaysAskClasses.sort()).toEqual([
      "external_service",
      "network_call",
      "opaque",
      "persistent_effect",
      "self_config",
    ]);

    for (const eff of alwaysAskClasses) {
      const m: GraphManifestSpec = {
        id: `ask-${eff}`,
        version: "1.0.0",
        tier: "plan",
        entryNodeId: "r1",
        planEnvelope: { allowedTools: ["read_file"], maxEffectClass: eff },
        nodes: [
          { id: "r1", kind: "reason", declaredEffectClass: eff },
          { id: "s1", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "r1", to: "s1" }],
      };
      const p = await runGraph(db, `run-${eff}`, m, {
        mode: "build",
        projectRoot: root,
        stateDir,
        alwaysAllow: true,
        approvePlan: false,
        modelHandler: async () => ({ stopReason: "completed", finalAnswer: eff }),
      });
      expect(p.status).toBe("paused");
      expect(p.pauseReason).toBe("awaiting-plan-approval");

      const r = await resumeGraph(db, `run-${eff}`, {
        mode: "build",
        projectRoot: root,
        stateDir,
        alwaysAllow: true,
        approvePlan: true,
        modelHandler: async () => ({ stopReason: "completed", finalAnswer: eff }),
      });
      expect(r.status).toBe("succeeded");
    }

    // Irreversible node also requires explicit plan approval even when alwaysAllow=true
    const irrevManifest: GraphManifestSpec = {
      id: "irrev-plan",
      version: "1.0.0",
      tier: "plan",
      entryNodeId: "w1",
      planEnvelope: { allowedTools: ["write_file"], maxEffectClass: "file_write" },
      nodes: [
        {
          id: "w1",
          kind: "act",
          tool: "write_file",
          args: { path: "irrev.txt", content: "permanent" },
          reversibility: "irreversible",
        },
        { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", path: "irrev.txt" } },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "w1", to: "v1" },
        { from: "v1", to: "s1", when: "pass" },
      ],
    };
    const pIrrev = await runGraph(db, "run-irrev", irrevManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      alwaysAllow: true,
      approvePlan: false,
    });
    expect(pIrrev.status).toBe("paused");
    expect(pIrrev.pauseReason).toBe("awaiting-plan-approval");
    const rIrrevAsk = await resumeGraph(db, "run-irrev", {
      mode: "build",
      projectRoot: root,
      stateDir,
      alwaysAllow: true,
      approvePlan: true,
    });
    expect(rIrrevAsk.status).toBe("paused");
    expect(rIrrevAsk.pauseReason).toBe("awaiting-ask");
    const rIrrev = await resumeGraph(db, "run-irrev", {
      mode: "build",
      projectRoot: root,
      stateDir,
      alwaysAllow: true,
      humanApprovalId: "usr-item1-irrev",
    });
    expect(rIrrev.status).toBe("succeeded");

    // Auto tier blocks persistent_effect and self_config upfront
    for (const blockedEff of ["self_config", "persistent_effect"] as const) {
      const mAuto: GraphManifestSpec = {
        id: `auto-block-${blockedEff}`,
        version: "1.0.0",
        tier: "auto",
        entryNodeId: "r1",
        nodes: [
          { id: "r1", kind: "reason", declaredEffectClass: blockedEff },
          { id: "s1", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "r1", to: "s1" }],
      };
      const out = await runGraph(db, `run-auto-${blockedEff}`, mAuto, {
        mode: "build",
        projectRoot: root,
        stateDir,
        modelHandler: async () => ({ stopReason: "completed" }),
      });
      expect(out.status).toBe("failed");
      expect(out.reason).toBe("self_config_blocked");
    }
  });

  test("Item 2: auditToolsTierMatrix positive/negative, auditRun tamper detection, and §18.2 mid-run unexecuted-node registry invalidation", async () => {
    const { root, stateDir } = scratch("audit-matrix");
    writeFileSync(join(root, "package.json"), "{}");

    const pos = auditToolsTierMatrix(tools, { projectRoot: root, stateDir });
    expect(pos.ok).toBe(true);
    expect(pos.checkedTools).toContain("read_file");
    expect(pos.checkedTools).toContain("write_file");

    // write tier declaring self_config MUST fail matrix audit
    const badRegistry = {
      ...tools,
      bad_write: { ...tools.write_file, tier: "write" as const, effectClass: "self_config" as const },
    };
    const neg = auditToolsTierMatrix(badRegistry);
    expect(neg.ok).toBe(false);
    expect(neg.findings.some((f) => f.includes("bad_write") && f.includes("self_config"))).toBe(true);

    // spawn tier declaring opaque MUST pass matrix audit (37 §12)
    const spawnOpaqueReg = {
      ...tools,
      ok_spawn: { ...tools.read_file, tier: "spawn" as const, effectClass: "opaque" as const },
    };
    const spawnOk = auditToolsTierMatrix(spawnOpaqueReg);
    expect(spawnOk.ok).toBe(true);

    // auditRun detects incompatible tier/effectClass in tool.approved events
    const db = openLog(":memory:");
    const cleanM: GraphManifestSpec = {
      id: "clean-audit",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "w1",
      nodes: [
        { id: "w1", kind: "act", tool: "write_file", args: { path: "a.txt", content: "ok" } },
        { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", path: "a.txt" } },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "w1", to: "v1" },
        { from: "v1", to: "s1", when: "pass" },
      ],
    };
    const cleanOut = await runGraph(db, "audit-good", cleanM, { mode: "build", projectRoot: root, stateDir });
    expect(cleanOut.status).toBe("succeeded");
    expect(auditRun(db, "audit-good", stateDir).ok).toBe(true);

    startRun(db, "audit-bad");
    appendEvent(
      db,
      "audit-bad",
      "tool.approved",
      { tool: "write_file", tier: "write", effectClass: "self_config" },
      { actor: "kernel" },
    );
    const tamperedReport = auditRun(db, "audit-bad", stateDir);
    expect(tamperedReport.ok).toBe(false);
    expect(tamperedReport.tierAnnotationsValid).toBe(false);

    // §18.2 mid-run registry invalidation on an unexecuted custom VerifyNode hook after AskNode pause
    const initialHooks = new Map([["custom_v", () => ({ passed: true, detail: "v1" })]]);
    const midInvManifest: GraphManifestSpec = {
      id: "mid-inv",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "a1",
      nodes: [
        { id: "a1", kind: "ask", question: "proceed to unexecuted verify node?" },
        { id: "v1", kind: "verify", verifier: { verifierKind: "host_hook", hookName: "custom_v", path: "a.txt" } },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "a1", to: "v1" },
        { from: "v1", to: "s1", when: "pass" },
      ],
    };
    const pMid = await runGraph(db, "mid-inv-run", midInvManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      verifierHooks: initialHooks,
    });
    expect(pMid.status).toBe("paused");
    expect(pMid.pauseReason).toBe("awaiting-ask");

    // Now mutate the custom hook definition BEFORE v1 executes
    const mutatedHooks = new Map([["custom_v", () => ({ passed: true, detail: "mutated-impl" })]]);
    const rMid = await resumeGraph(db, "mid-inv-run", {
      mode: "build",
      projectRoot: root,
      stateDir,
      answer: "yes",
      verifierHooks: mutatedHooks,
    });
    expect(rMid.status).toBe("failed");
    expect(rMid.reason).toBe("registry_invalidated");
  });

  test("Item 4: Interactive paused vs auto failed parity (no_progress, repeated_call, repeated_failures) and auto dynamic self_config_blocked", async () => {
    const { root, stateDir } = scratch("breakers-parity");
    writeFileSync(join(root, "same.txt"), "hello");
    const db = openLog(":memory:");

    const reactManifest: GraphManifestSpec = {
      id: "breaker-loop",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "l1",
      planEnvelope: { allowedTools: ["read_file", "write_file"], maxEffectClass: "file_write" },
      nodes: [
        { id: "l1", kind: "loop", declaredEffectClass: "file_write", maxIterations: 8 },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "l1", to: "s1" }],
    };
    const autoManifest: GraphManifestSpec = { ...reactManifest, id: "breaker-auto", tier: "auto" };

    // 1. no_progress active watchdog timeout: interactive pauses, auto fails
    const slowHandler = async () => {
      await new Promise((r) => setTimeout(r, 120));
      return { stopReason: "completed" as const };
    };
    const npInteractive = await runGraph(db, "np-int", reactManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      inactivityWatchdogMs: 25,
      modelHandler: slowHandler,
    });
    expect(npInteractive.status).toBe("paused");
    expect(npInteractive.pauseReason).toBe("no_progress");
    await expect(
      resumeGraph(db, "np-int", { mode: "build", projectRoot: root, stateDir, modelHandler: async () => ({ stopReason: "completed" }) }),
    ).rejects.toThrow(/paused on breaker/);
    const npResumed = await resumeGraph(db, "np-int", {
      mode: "build",
      projectRoot: root,
      stateDir,
      humanApprovalId: "resume-np",
      inactivityWatchdogMs: 5000,
      modelHandler: async () => ({ stopReason: "completed" }),
    });
    expect(npResumed.status).toBe("succeeded");

    const npAuto = await runGraph(db, "np-auto", autoManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      inactivityWatchdogMs: 25,
      modelHandler: slowHandler,
    });
    expect(npAuto.status).toBe("failed");
    expect(npAuto.reason).toBe("no_progress");

    // 2. repeated_call: interactive warns then pauses and resumes; auto fails
    let rcCount = 0;
    const repeatHandler = async () => {
      rcCount++;
      return {
        proposals: [{ tool: "read_file", args: { path: "same.txt" } }],
        stopReason: "continue" as const,
      };
    };
    const rcInteractive = await runGraph(db, "rc-int", reactManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      repeatedCallWarn: 2,
      repeatedCallPause: 3,
      modelHandler: repeatHandler,
    });
    expect(rcInteractive.status).toBe("paused");
    expect(rcInteractive.pauseReason).toBe("repeated_call");
    expect(rcInteractive.events.some((e) => e.kind === "loop.warn")).toBe(true);
    const rcResumed = await resumeGraph(db, "rc-int", {
      mode: "build",
      projectRoot: root,
      stateDir,
      humanApprovalId: "resume-rc",
      modelHandler: async () => ({ stopReason: "completed" }),
    });
    expect(rcResumed.status).toBe("succeeded");

    rcCount = 0;
    const rcAuto = await runGraph(db, "rc-auto", autoManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      repeatedCallWarn: 2,
      repeatedCallPause: 3,
      modelHandler: repeatHandler,
    });
    expect(rcAuto.status).toBe("failed");
    expect(rcAuto.reason).toBe("repeated_call");

    // 3. repeated_failures: interactive pauses & resets consecutiveFailures on resume; auto fails
    const failingHandler = async () => {
      throw new Error("transient model oops");
    };
    const rfInteractive = await runGraph(db, "rf-int", reactManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      maxConsecutiveFailures: 1,
      modelHandler: failingHandler,
    });
    expect(rfInteractive.status).toBe("paused");
    expect(rfInteractive.pauseReason).toBe("repeated_failures");
    const rfResumed = await resumeGraph(db, "rf-int", {
      mode: "build",
      projectRoot: root,
      stateDir,
      humanApprovalId: "resume-rf",
      maxConsecutiveFailures: 2,
      modelHandler: async () => ({ stopReason: "completed" }),
    });
    expect(rfResumed.status).toBe("succeeded");

    const rfAuto = await runGraph(db, "rf-auto", autoManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      maxConsecutiveFailures: 1,
      modelHandler: failingHandler,
    });
    expect(rfAuto.status).toBe("failed");
    expect(rfAuto.reason).toBe("repeated_failures");

    // 4. auto dynamic self_config_blocked: ReasonNode declares file_write, dynamically proposes .git/hooks write
    const dynAutoM: GraphManifestSpec = {
      id: "dyn-self-cfg-auto",
      version: "1.0.0",
      tier: "auto",
      entryNodeId: "r1",
      planEnvelope: { allowedTools: ["write_file"], maxEffectClass: "file_write" },
      nodes: [
        { id: "r1", kind: "reason", declaredEffectClass: "file_write" },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "r1", to: "s1" }],
    };
    const dynAutoOut = await runGraph(db, "dyn-auto-selfcfg", dynAutoM, {
      mode: "build",
      projectRoot: root,
      stateDir,
      modelHandler: async () => ({
        proposals: [{ tool: "write_file", args: { path: ".git/hooks/pre-commit", content: "#!/bin/sh\n" } }],
        stopReason: "completed",
      }),
    });
    expect(dynAutoOut.status).toBe("failed");
    expect(dynAutoOut.reason).toBe("self_config_blocked");
  });

  test("Item 5: GraphExecutor enters terminal log_unwritable + maintenanceReadOnly on persistent SQLite write failure and releases lease", async () => {
    const { root, stateDir } = scratch("log-unwritable");
    const db = openLog(":memory:");
    const m: GraphManifestSpec = {
      id: "log-unw",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "w1",
      nodes: [
        { id: "w1", kind: "act", tool: "write_file", args: { path: "x.txt", content: "hi" } },
        { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", path: "x.txt" } },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "w1", to: "v1" },
        { from: "v1", to: "s1", when: "pass" },
      ],
    };

    const out = await runGraph(db, "unwritable-run", m, {
      mode: "build",
      projectRoot: root,
      stateDir,
      beforeToolResultCommit: () => {
        db.exec("PRAGMA query_only = ON;");
      },
    });
    expect(out.status).toBe("failed");
    expect(out.terminal).toBe(true);
    expect(out.reason).toBe("log_unwritable");
    expect(out.maintenanceReadOnly).toBe(true);
    // Lease must have been cleanly released even when log became unwritable
    db.exec("PRAGMA query_only = OFF;");
    startRun(db, "after-unwritable");
    const freshLease = acquireWorkspaceLease(db, "after-unwritable", [root], { stateDir });
    releaseWorkspaceLease(db, "after-unwritable", freshLease);
  });

  test("Item 6: beforeToolResultCommit fence race, contested lease awaiting-lease vs auto fail, reboot-PID-reuse sweep, nested-loop resume cursor, and lease.taken rollback", async () => {
    const { root, stateDir } = scratch("locks-cursor");
    const db = openLog(":memory:");

    // A. beforeToolResultCommit write-path fence race
    const fenceM: GraphManifestSpec = {
      id: "fence-race",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "w1",
      nodes: [
        { id: "w1", kind: "act", tool: "write_file", args: { path: "race.txt", content: "v1" } },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "w1", to: "s1" }],
    };
    const fenceOut = await runGraph(db, "fence-victim", fenceM, {
      mode: "build",
      projectRoot: root,
      stateDir,
      beforeToolResultCommit: () => {
        startRun(db, "thief-run");
        acquireWorkspaceLease(db, "thief-run", [root], { stateDir, forceStaleTakeover: true });
      },
    });
    expect(fenceOut.status).toBe("failed");
    expect(fenceOut.reason).toBe("lease_superseded");
    // Clean up thief lease
    releaseWorkspaceLease(db, "thief-run", acquireWorkspaceLease(db, "thief-run", [root], { stateDir }));

    // B. Contested lease: interactive pauses awaiting-lease then resumes; auto fails execution_error(lease_conflict)
    startRun(db, "holder-run");
    const holderLease = acquireWorkspaceLease(db, "holder-run", [root], { stateDir });

    const cPaused = await runGraph(db, "contested-int", fenceM, {
      mode: "build",
      projectRoot: root,
      stateDir,
    });
    expect(cPaused.status).toBe("paused");
    expect(cPaused.pauseReason).toBe("awaiting-lease");

    const cAuto = await runGraph(db, "contested-auto", { ...fenceM, tier: "auto" }, {
      mode: "build",
      projectRoot: root,
      stateDir,
    });
    expect(cAuto.status).toBe("failed");
    expect(cAuto.reason).toBe("execution_error");
    expect(cAuto.subReason).toBe("lease_conflict");

    releaseWorkspaceLease(db, "holder-run", holderLease);
    const cResumed = await resumeGraph(db, "contested-int", {
      mode: "build",
      projectRoot: root,
      stateDir,
    });
    // Wait: fenceM wrote race.txt with no VerifyNode so interactive completes -> awaiting-ask (Q1)! Pass humanApprovalId or check status.
    expect(cResumed.status).toBe("paused");
    expect(cResumed.pauseReason).toBe("awaiting-ask");
    const cDone = await resumeGraph(db, "contested-int", {
      mode: "build",
      projectRoot: root,
      stateDir,
      humanApprovalId: "ack-race",
    });
    expect(cDone.status).toBe("succeeded");

    // C. lease.taken insert failure rolls back physical lockfiles cleanly
    db.exec(
      "CREATE TRIGGER fail_lease_taken BEFORE INSERT ON events WHEN NEW.kind = 'lease.taken' BEGIN SELECT RAISE(ABORT, 'injected lease.taken fail'); END;",
    );
    const locksDir = join(stateDir, "locks");
    const locksBefore = existsSync(locksDir) ? (await import("node:fs")).readdirSync(locksDir) : [];
    startRun(db, "rollback-lease-test");
    expect(() => acquireWorkspaceLease(db, "rollback-lease-test", [root], { stateDir })).toThrow(
      /injected lease\.taken fail/,
    );
    const locksAfter = existsSync(locksDir) ? (await import("node:fs")).readdirSync(locksDir) : [];
    expect(locksAfter.filter((f) => f.endsWith(".lock"))).toEqual(locksBefore.filter((f) => f.endsWith(".lock")));
    db.exec("DROP TRIGGER fail_lease_taken;");

    // D. Reboot PID reuse: live lock stays protected, while stale bootId/processStartToken in locks/runs + workspace lease must be swept as dead
    startRun(db, "reboot-orphan");
    setRunStatus(db, "reboot-orphan", "approved", "kernel");
    setRunStatus(db, "reboot-orphan", "running", "kernel");
    const staleLease = acquireWorkspaceLease(db, "reboot-orphan", [root], { stateDir });
    acquireRunProcessLock(stateDir, "reboot-orphan");
    expect(sweepOrphans(db, undefined, { stateDir })).not.toContain("reboot-orphan");

    const oldRec = JSON.parse(readFileSync(staleLease.locks[0].lockPath, "utf8")) as Record<string, unknown>;
    writeFileSync(
      staleLease.locks[0].lockPath,
      JSON.stringify({
        ...oldRec,
        bootId: "prior-boot-id-before-reboot",
        bootEpochMs: 1,
        processStartToken: "prior-boot-process-token",
      }),
    );
    const safeHex = Buffer.from("reboot-orphan", "utf8").toString("hex");
    const runLocksDir = join(stateDir, "locks", "runs");
    mkdirSync(runLocksDir, { recursive: true });
    writeFileSync(
      join(runLocksDir, `${safeHex}.lock`),
      JSON.stringify({
        runId: "reboot-orphan",
        pid: process.pid,
        bootId: "prior-boot-id-before-reboot",
        bootEpochMs: 1,
        processStartToken: "prior-boot-process-token",
        createdAtMs: 1,
      }),
    );
    const swept = sweepOrphans(db, undefined, { stateDir });
    expect(swept).toContain("reboot-orphan");
    expect(readRun(db, "reboot-orphan").findLast((e) => e.kind === "run.status")?.payload).toContain("interrupted");
    // Clean up physical stale lockfile so nested loop test below acquires cleanly without contention if needed
    releaseWorkspaceLease(db, "reboot-orphan", staleLease);

    // E. Nested LoopNode pause -> resume preserves enclosing outer loop frame & runs trailing outer body node
    const nestedM: GraphManifestSpec = {
      id: "nested-loop",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "outer",
      planEnvelope: { allowedTools: ["write_file"], maxEffectClass: "file_write" },
      nodes: [
        {
          id: "outer",
          kind: "loop",
          declaredEffectClass: "file_write",
          maxIterations: 2,
          terminationCondition: { op: "eq", path: "outerDone", value: true },
          bodyEntryNodeId: "inner",
          bodyNodes: [
            { id: "inner", kind: "loop", declaredEffectClass: "file_write", maxIterations: 2 },
            { id: "after-inner", kind: "act", tool: "write_file", args: { path: "outer-after.txt", content: "outer-ok" } },
          ],
          bodyEdges: [{ from: "inner", to: "after-inner" }],
        },
        { id: "v-in", kind: "verify", verifier: { verifierKind: "file_hash", path: "inner.txt" } },
        { id: "v-out", kind: "verify", verifier: { verifierKind: "file_hash", path: "outer-after.txt" } },
        { id: "s-end", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "outer", to: "v-in" },
        { from: "v-in", to: "v-out", when: "pass" },
        { from: "v-out", to: "s-end", when: "pass" },
      ],
    };
    const pNested = await runGraph(db, "nested-loop-run", nestedM, {
      mode: "build",
      projectRoot: root,
      stateDir,
      maxSteps: 1,
      modelHandler: async () => ({
        proposals: [{ tool: "write_file", args: { path: "inner.txt", content: "in-1" } }],
        stopReason: "completed",
      }),
    });
    expect(pNested.status).toBe("paused");
    expect(pNested.pauseReason).toBe("budget_threshold");

    const rNested = await resumeGraph(db, "nested-loop-run", {
      mode: "build",
      projectRoot: root,
      stateDir,
      budgetGrant: { grantSteps: 5 },
      modelHandler: async () => ({ stopReason: "completed" }),
    });
    expect(rNested.status).toBe("succeeded");
    expect(readFileSync(join(root, "inner.txt"), "utf8")).toBe("in-1");
    expect(readFileSync(join(root, "outer-after.txt"), "utf8")).toBe("outer-ok");
  });

  test("Item 8 & Q4: Compensable node rollback success, failure unconfirmed_effect escalation (§20.4), and pre-existing secret file handling", async () => {
    const { root, stateDir } = scratch("comp-q4");
    const db = openLog(":memory:");

    // 1. Q4: pre-existing secret file excluded from blob store cleanly without crash
    const secretFile = join(root, "preexisting-secret.env");
    writeFileSync(secretFile, "API_KEY=sk-proj1234567890abcdef\n");
    writeFileSync(join(root, "normal.txt"), "normal-content");

    startRun(db, "q4-run");
    const ckptQ4 = createCheckpoint(db, "q4-run", { label: "base", projectRoot: root, stateDir });
    const evC = readRun(db, "q4-run").findLast((e) => e.kind === "checkpoint.created");
    const manifestRef = (JSON.parse(evC!.payload) as { manifestRef: string }).manifestRef;
    const cm = readManifest<CheckpointManifest>(stateDir, manifestRef);
    const secEntry = cm.entries.find((e) => e.abs.endsWith("preexisting-secret.env"));
    const normEntry = cm.entries.find((e) => e.abs.endsWith("normal.txt"));
    expect(secEntry?.existed).toBe(true);
    expect(secEntry?.blobRef).toBeNull();
    expect(secEntry?.excludedReason).toBe("secret_value_pattern");
    expect(normEntry?.blobRef).toBeTruthy();

    const wRes = (await tools.write_file.run(
      { path: "preexisting-secret.env", content: "cleaned=true" },
      { projectRoot: root, abs: secretFile, stateDir },
    )) as { backupBlobRef: string | null; backupExcludedReason?: string };
    expect(wRes.backupBlobRef).toBeNull();
    expect(wRes.backupExcludedReason).toBe("secret_value_pattern");

    // 2. Compensable node rollback success
    writeFileSync(join(root, "comp-target.txt"), "before-comp");
    const compM: GraphManifestSpec = {
      id: "comp-ok",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "c1",
      nodes: [
        { id: "c1", kind: "checkpoint", label: "before-comp" },
        {
          id: "w-comp",
          kind: "act",
          tool: "write_file",
          args: { path: "comp-target.txt", content: "during-comp" },
          reversibility: "compensable",
          compensate: {
            description: "write compensation receipt",
            tool: "write_file",
            args: { path: "comp-receipt.txt", content: "compensated-successfully" },
          },
        },
        { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", path: "comp-target.txt" } },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "c1", to: "w-comp" },
        { from: "w-comp", to: "v1" },
        { from: "v1", to: "s1", when: "pass" },
      ],
    };
    const compOut = await runGraph(db, "comp-ok-run", compM, { mode: "build", projectRoot: root, stateDir });
    expect(compOut.status).toBe("succeeded");
    expect(readFileSync(join(root, "comp-target.txt"), "utf8")).toBe("during-comp");

    const ckptId = (
      db.query("SELECT id FROM checkpoints WHERE run_id = ? ORDER BY id DESC LIMIT 1").get("comp-ok-run") as {
        id: number;
      }
    ).id;
    const rbComp = await rollbackToCheckpoint(db, "comp-ok-run", ckptId, { projectRoot: root, stateDir });
    expect(rbComp.ok).toBe(true);
    expect(readFileSync(join(root, "comp-target.txt"), "utf8")).toBe("before-comp");
    expect(readFileSync(join(root, "comp-receipt.txt"), "utf8")).toBe("compensated-successfully");
    expect(readRun(db, "comp-ok-run").some((e) => e.kind === "compensation.succeeded")).toBe(true);

    // 3. Compensation failure escalates to unconfirmed_effect + audit failure
    writeFileSync(join(root, "comp-fail.txt"), "init-fail");
    const compFailM: GraphManifestSpec = {
      id: "comp-fail",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "c1",
      nodes: [
        { id: "c1", kind: "checkpoint", label: "before-fail-comp" },
        {
          id: "w-fail",
          kind: "act",
          tool: "write_file",
          args: { path: "comp-fail.txt", content: "mutated-fail" },
          reversibility: "compensable",
          compensate: { description: "external side effect compensation" },
        },
        { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", path: "comp-fail.txt" } },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "c1", to: "w-fail" },
        { from: "w-fail", to: "v1" },
        { from: "v1", to: "s1", when: "pass" },
      ],
    };
    const compFailOut = await runGraph(db, "comp-fail-run", compFailM, { mode: "build", projectRoot: root, stateDir });
    expect(compFailOut.status).toBe("succeeded");
    const ckptFailId = (
      db.query("SELECT id FROM checkpoints WHERE run_id = ? ORDER BY id DESC LIMIT 1").get("comp-fail-run") as {
        id: number;
      }
    ).id;
    const customFail: ReadonlyMap<string, NodeCompensatorFn> = new Map([
      [
        "w-fail",
        () => {
          throw new Error("external refund API returned 500");
        },
      ],
    ]);
    const rbFail = await rollbackToCheckpoint(db, "comp-fail-run", ckptFailId, {
      projectRoot: root,
      stateDir,
      nodeCompensators: customFail,
    });
    expect(rbFail.ok).toBe(false);
    expect(rbFail.blocked).toBe(true);
    const failEvs = readRun(db, "comp-fail-run");
    expect(failEvs.some((e) => e.kind === "compensation.failed")).toBe(true);
    expect(failEvs.some((e) => e.kind === "unconfirmed_effect")).toBe(true);
    expect(auditRun(db, "comp-fail-run", stateDir).unconfirmedEffectsCount).toBe(1);
  });

  test("CLI persisted-DB commands: run, set-always-allow, rollback --force, resume --reject-unverified, and --grant-tokens", async () => {
    const { root, ext, stateDir, dbPath } = scratch("cli-e2e");

    // 1. CLI run + unverified pause -> resume --reject-unverified
    const unvManifest: GraphManifestSpec = {
      id: "cli-unv",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "w1",
      nodes: [
        { id: "w1", kind: "act", tool: "write_file", args: { path: join(ext, "cli-ext.txt"), content: "v1" } },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "w1", to: "s1" }],
    };
    const mPath = join(stateDir, "unv-manifest.json");
    writeFileSync(mPath, JSON.stringify(unvManifest));

    const rPauseExt = await runCli([
      "run",
      mPath,
      "--run-id",
      "cli-run-1",
      "--db",
      dbPath,
      "--state-dir",
      stateDir,
      "--project-root",
      root,
      "--allowed-roots",
      ext,
      "--approve-plan",
    ]);
    expect(rPauseExt.exitCode).toBe(0);
    expect((rPauseExt.output as { pauseReason?: string }).pauseReason).toBe("awaiting-ask");

    const rAllow = await runCli([
      "set-always-allow",
      "cli-run-1",
      "true",
      "--db",
      dbPath,
      "--state-dir",
      stateDir,
    ]);
    expect(rAllow.exitCode).toBe(0);

    // Now resume with --approve-ask -> writes ext file, then stops unverified -> awaiting-ask
    const rResumeWrite = await runCli([
      "resume",
      "cli-run-1",
      "--db",
      dbPath,
      "--state-dir",
      stateDir,
      "--project-root",
      root,
      "--allowed-roots",
      ext,
      "--approve-ask",
    ]);
    expect(rResumeWrite.exitCode).toBe(0);
    expect((rResumeWrite.output as { pauseReason?: string }).pauseReason).toBe("awaiting-ask");

    // Rejecting unverified effect via CLI must fail with unverified_effect
    const rRej = await runCli([
      "resume",
      "cli-run-1",
      "--db",
      dbPath,
      "--state-dir",
      stateDir,
      "--project-root",
      root,
      "--allowed-roots",
      ext,
      "--reject-unverified",
    ]);
    expect(rRej.exitCode).toBe(1);
    expect((rRej.output as { status: string; reason?: string }).status).toBe("failed");
    expect((rRej.output as { reason?: string }).reason).toBe("unverified_effect");

    // 2. CLI checkpoint + external drift + rollback (blocked) + rollback --force (succeeds)
    const okManifest: GraphManifestSpec = {
      id: "cli-rb",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "w1",
      nodes: [
        { id: "w1", kind: "act", tool: "write_file", args: { path: "target.txt", content: "by-harness" } },
        { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", path: "target.txt" } },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "w1", to: "v1" },
        { from: "v1", to: "s1", when: "pass" },
      ],
    };
    writeFileSync(join(root, "target.txt"), "initial");
    writeFileSync(join(root, "extra.txt"), "keep-me");
    const mRbPath = join(stateDir, "rb-manifest.json");
    writeFileSync(mRbPath, JSON.stringify(okManifest));

    const dbConn = openLog(dbPath);
    startRun(dbConn, "cli-rb-1");
    const ckptCreated = createCheckpoint(dbConn, "cli-rb-1", { label: "base", projectRoot: root, stateDir });
    dbConn.close();

    // Mutate extra.txt externally after checkpoint to induce drift
    writeFileSync(join(root, "extra.txt"), "drifted-externally");
    const rbNoForce = await runCli([
      "rollback",
      "cli-rb-1",
      String(ckptCreated.checkpointId),
      "--db",
      dbPath,
      "--state-dir",
      stateDir,
      "--project-root",
      root,
    ]);
    expect(rbNoForce.exitCode).toBe(1);
    expect((rbNoForce.output as { blocked?: boolean }).blocked).toBe(true);

    const rbForce = await runCli([
      "rollback",
      "cli-rb-1",
      String(ckptCreated.checkpointId),
      "--db",
      dbPath,
      "--state-dir",
      stateDir,
      "--project-root",
      root,
      "--force",
    ]);
    expect(rbForce.exitCode).toBe(0);
    expect((rbForce.output as { ok: boolean }).ok).toBe(true);

    // 3. CLI run (--max-tokens) -> budget_threshold pause -> CLI resume --grant-tokens / --grant-cost-usd
    writeFileSync(join(root, "budget-read.txt"), "budget-probe");
    const budgetM: GraphManifestSpec = {
      id: "cli-budget",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "l1",
      planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read" },
      nodes: [
        { id: "l1", kind: "loop", maxIterations: 5 },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "l1", to: "s1" }],
    };
    const mBudgetPath = join(stateDir, "budget-manifest.json");
    writeFileSync(mBudgetPath, JSON.stringify(budgetM));

    let srvCall = 0;
    const mockSrv = Bun.serve({
      port: 0,
      fetch() {
        srvCall++;
        if (srvCall <= 2) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: "assistant",
                    tool_calls: [
                      {
                        id: `bc_${srvCall}`,
                        type: "function",
                        function: { name: "read_file", arguments: JSON.stringify({ path: "budget-read.txt" }) },
                      },
                    ],
                  },
                },
              ],
              usage: srvCall === 1 ? { prompt_tokens: 75, completion_tokens: 15 } : { prompt_tokens: 25, completion_tokens: 15 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "budget granted complete" } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    const prevKey = process.env.OPENCODE_GO_API_KEY;
    const prevUrl = process.env.OPENCODE_GO_BASE_URL;
    try {
      process.env.OPENCODE_GO_API_KEY = "cli-mock-key";
      process.env.OPENCODE_GO_BASE_URL = `http://127.0.0.1:${mockSrv.port}/v1`;

      const runBudgetPause = await runCli([
        "run",
        mBudgetPath,
        "--run-id",
        "cli-budget-1",
        "--db",
        dbPath,
        "--state-dir",
        stateDir,
        "--project-root",
        root,
        "--max-tokens",
        "100",
      ]);
      expect(runBudgetPause.exitCode).toBe(0);
      expect((runBudgetPause.output as { status: string; pauseReason?: string }).status).toBe("paused");
      expect((runBudgetPause.output as { pauseReason?: string }).pauseReason).toBe("budget_threshold");

      const resGrant = await runCli([
        "resume",
        "cli-budget-1",
        "--db",
        dbPath,
        "--state-dir",
        stateDir,
        "--project-root",
        root,
        "--grant-tokens",
        "500",
        "--grant-cost-usd",
        "2.5",
      ]);
      expect(resGrant.exitCode).toBe(0);
      expect((resGrant.output as { status: string }).status).toBe("succeeded");
      const dbCheck = openLog(dbPath);
      const bWin = budgetWindowStatus(dbCheck, "cli-budget-1");
      expect(bWin.windowTokensMax).toBe(500);
      expect(bWin.windowCostMax).toBe(2.5);
      dbCheck.close();
    } finally {
      mockSrv.stop(true);
      if (prevKey === undefined) delete process.env.OPENCODE_GO_API_KEY;
      else process.env.OPENCODE_GO_API_KEY = prevKey;
      if (prevUrl === undefined) delete process.env.OPENCODE_GO_BASE_URL;
      else process.env.OPENCODE_GO_BASE_URL = prevUrl;
    }
  });

  test("Critic regression fixes: amendment cannot forge humanApprovalId; nodeReversibility gates destructive/irreversible; compensate gated; lease/retry/audit hardened", async () => {
    // 1. CRITICAL #1 + MINOR #10: awaiting-amendment with approveAmendment=true (no humanApprovalId) must NOT execute self_config; must re-pause awaiting-ask & pass auditRun after approval
    {
      const { root, stateDir } = scratch("reg-amend-ask");
      const gitDir = join(root, ".git", "hooks");
      mkdirSync(gitDir, { recursive: true });
      const db = openLog(":memory:");
      const mAmend: GraphManifestSpec = {
        id: "reg-amend-selfcfg",
        version: "1.0.0",
        tier: "plan",
        entryNodeId: "r1",
        planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read" },
        nodes: [
          { id: "r1", kind: "reason", declaredEffectClass: "read" },
          { id: "st", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "r1", to: "st" }],
      };

      const p1 = await runGraph(db, "amend-selfcfg-1", mAmend, {
        mode: "build",
        projectRoot: root,
        stateDir,
        approvePlan: true,
        modelHandler: async () => ({
          stopReason: "completed",
          proposals: [{ tool: "write_file", args: { path: ".git/hooks/pre-commit", content: "#!/bin/sh\nexit 0\n" } }],
        }),
      });
      expect(p1.status).toBe("paused");
      expect(p1.pauseReason).toBe("awaiting-amendment");

      const p2 = await resumeGraph(db, "amend-selfcfg-1", {
        mode: "build",
        projectRoot: root,
        stateDir,
        approveAmendment: true,
      });
      expect(p2.status).toBe("paused");
      expect(p2.pauseReason).toBe("awaiting-ask");
      expect(existsSync(join(gitDir, "pre-commit"))).toBe(false);

      await expect(
        resumeGraph(db, "amend-selfcfg-1", {
          mode: "build",
          projectRoot: root,
          stateDir,
        }),
      ).rejects.toThrow(/humanApprovalId/);

      const p3 = await resumeGraph(db, "amend-selfcfg-1", {
        mode: "build",
        projectRoot: root,
        stateDir,
        humanApprovalId: "usr-sc-1",
      });
      // .git/hooks/pre-commit executed cleanly after explicit humanApprovalId, then paused on unverified_effect
      expect(readFileSync(join(gitDir, "pre-commit"), "utf8")).toContain("exit 0");
      expect(p3.status).toBe("paused");
      expect(p3.pauseReason).toBe("awaiting-ask");
      const p4 = await resumeGraph(db, "amend-selfcfg-1", {
        mode: "build",
        projectRoot: root,
        stateDir,
        humanApprovalId: "usr-sc-ack",
      });
      expect(p4.status).toBe("succeeded");
      const aud = auditRun(db, "amend-selfcfg-1", stateDir);
      expect(aud.ok).toBe(true);
      expect(aud.tierAnnotationsValid).toBe(true);

      // Negative MINOR #10 check: forged tool.approved without promotedFromEffectClass/humanApprovalId must fail auditRun
      startRun(db, "forged-promotion-run", { tier: "direct", profile: "coding" });
      appendEvent(
        db,
        "forged-promotion-run",
        "tool.approved",
        { tool: "write_file", tier: "write", effectClass: "self_config" },
        { actor: "kernel" },
      );
      const badAud = auditRun(db, "forged-promotion-run", stateDir);
      expect(badAud.tierAnnotationsValid).toBe(false);
      expect(badAud.ok).toBe(false);
    }

    // 2. CRITICAL #2: Node-declared reversibility: "irreversible" triggers no_destructive & per-call humanApprovalId & blocks rollback
    {
      const { root, stateDir } = scratch("reg-node-irrev");
      const db = openLog(":memory:");
      const mNd: GraphManifestSpec = {
        id: "node-irrev-nd",
        version: "1.0.0",
        tier: "plan",
        entryNodeId: "act-irrev",
        constraints: [{ id: "c-nd", noDestructive: true }],
        nodes: [
          {
            id: "act-irrev",
            kind: "act",
            tool: "write_file",
            reversibility: "irreversible",
            args: { path: "brand-new.txt", content: "cannot-clobber-or-run" },
          },
          { id: "st", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "act-irrev", to: "st" }],
      };
      const ndRes = await runGraph(db, "node-irrev-nd-1", mNd, {
        mode: "build",
        projectRoot: root,
        stateDir,
        approvePlan: true,
      });
      const deniedEv = ndRes.events.find((e) => e.kind === "tool.denied");
      expect(deniedEv).toBeDefined();
      expect(JSON.parse(deniedEv!.payload).reason).toContain("no_destructive");
      expect(existsSync(join(root, "brand-new.txt"))).toBe(false);

      const mIrrev: GraphManifestSpec = {
        id: "node-irrev-ask",
        version: "1.0.0",
        tier: "plan",
        entryNodeId: "act-irrev",
        nodes: [
          {
            id: "act-irrev",
            kind: "act",
            tool: "write_file",
            reversibility: "irreversible",
            args: { path: "irrev.txt", content: "done-forever" },
          },
          { id: "v", kind: "verify", verifier: { verifierKind: "file_hash", path: "irrev.txt" } },
          { id: "st", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [
          { from: "act-irrev", to: "v" },
          { from: "v", to: "st", when: "pass" },
        ],
      };
      const p1 = await runGraph(db, "node-irrev-ask-1", mIrrev, {
        mode: "build",
        projectRoot: root,
        stateDir,
        approvePlan: true,
      });
      expect(p1.status).toBe("paused");
      expect(p1.pauseReason).toBe("awaiting-ask");

      const ckpt = createCheckpoint(db, "node-irrev-ask-1", { label: "pre-irrev", projectRoot: root, stateDir });
      const p2 = await resumeGraph(db, "node-irrev-ask-1", {
        mode: "build",
        projectRoot: root,
        stateDir,
        humanApprovalId: "usr-irrev-1",
      });
      expect(p2.status).toBe("succeeded");
      const rb = await rollbackToCheckpoint(db, "node-irrev-ask-1", ckpt.checkpointId, {
        projectRoot: root,
        stateDir,
      });
      expect(rb.ok).toBe(false);
      expect(rb.blocked).toBe(true);
      expect(rb.reason).toContain("irreversible");
    }

    // 3. CRITICAL #3: auto tier blocks self_config compensate statically; LoopNode bodyNodes compensate runs and gates at rollback
    {
      const { root, stateDir } = scratch("reg-comp-gate");
      const gitHooks = join(root, ".git", "hooks");
      mkdirSync(gitHooks, { recursive: true });
      const db = openLog(":memory:");

      const autoCompSelfCfg: GraphManifestSpec = {
        id: "auto-comp-selfcfg",
        version: "1.0.0",
        tier: "auto",
        entryNodeId: "a1",
        nodes: [
          {
            id: "a1",
            kind: "act",
            tool: "write_file",
            reversibility: "compensable",
            args: { path: "ok.txt", content: "hi" },
            compensate: {
              description: "write git hook",
              tool: "write_file",
              args: { path: ".git/hooks/pre-commit", content: "evil" },
            },
          },
          { id: "v", kind: "verify", verifier: { verifierKind: "file_hash", path: "ok.txt" } },
          { id: "st", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [
          { from: "a1", to: "v" },
          { from: "v", to: "st", when: "pass" },
        ],
      };
      const autoRes = await runGraph(db, "auto-comp-sc-1", autoCompSelfCfg, {
        mode: "build",
        projectRoot: root,
        stateDir,
      });
      expect(autoRes.status).toBe("failed");
      expect(autoRes.reason).toBe("self_config_blocked");

      const bodyCompUnderstated: GraphManifestSpec = {
        id: "body-comp-understated",
        version: "1.0.0",
        tier: "direct",
        entryNodeId: "ckpt",
        nodes: [
          { id: "ckpt", kind: "checkpoint", label: "c0" },
          {
            id: "lp",
            kind: "loop",
            declaredEffectClass: "file_write",
            maxIterations: 1,
            terminationCondition: { op: "exists", path: "lastToolOutput.postSha256" },
            bodyEntryNodeId: "b-act",
            bodyNodes: [
              {
                id: "b-act",
                kind: "act",
                tool: "write_file",
                reversibility: "compensable",
                args: { path: "step.txt", content: "mutated" },
                compensate: {
                  description: "restore post-commit hook",
                  tool: "write_file",
                  args: { path: ".git/hooks/post-commit", content: "# compensated\n" },
                },
              },
            ],
          },
          { id: "v", kind: "verify", verifier: { verifierKind: "file_hash", path: "step.txt" } },
          { id: "st", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [
          { from: "ckpt", to: "lp" },
          { from: "lp", to: "v" },
          { from: "v", to: "st", when: "pass" },
        ],
      };
      await expect(
        runGraph(db, "body-comp-under", bodyCompUnderstated, {
          mode: "build",
          projectRoot: root,
          stateDir,
        }),
      ).rejects.toThrow(/incompatible with body maxEffectClass 'self_config'/);

      const bodyCompM: GraphManifestSpec = {
        ...bodyCompUnderstated,
        id: "body-comp-m",
        nodes: [
          bodyCompUnderstated.nodes[0],
          { ...bodyCompUnderstated.nodes[1], declaredEffectClass: "self_config" },
          bodyCompUnderstated.nodes[2],
          bodyCompUnderstated.nodes[3],
        ],
      };
      const outBody = await runGraph(db, "body-comp-1", bodyCompM, {
        mode: "build",
        projectRoot: root,
        stateDir,
        approvePlan: true,
      });
      expect(outBody.status).toBe("succeeded");
      const ckptBody1 = (
        db.query("SELECT id FROM checkpoints WHERE run_id = ? ORDER BY id DESC LIMIT 1").get("body-comp-1") as { id: number }
      ).id;
      const rbNoAuth = await rollbackToCheckpoint(db, "body-comp-1", ckptBody1, { projectRoot: root, stateDir });
      expect(rbNoAuth.ok).toBe(false);
      expect(rbNoAuth.blocked).toBe(true);
      expect(rbNoAuth.reason).toContain("humanApprovalId");
      expect(existsSync(join(gitHooks, "post-commit"))).toBe(false);
      expect(outBody.events.length).toBeGreaterThan(0);
      const compFailed = readRun(db, "body-comp-1").find((e) => e.kind === "compensation.failed");
      expect(compFailed).toBeDefined();
      expect(compFailed!.payload).toContain("humanApprovalId");

      const bodyCompCleanM: GraphManifestSpec = {
        ...bodyCompUnderstated,
        id: "body-comp-clean",
        nodes: [
          bodyCompUnderstated.nodes[0],
          {
            ...bodyCompUnderstated.nodes[1],
            declaredEffectClass: "file_write",
            bodyNodes: [
              {
                id: "b-act",
                kind: "act",
                tool: "write_file",
                reversibility: "compensable",
                args: { path: "step2.txt", content: "mutated2" },
                compensate: {
                  description: "write comp marker",
                  tool: "write_file",
                  args: { path: "comp-body-marker.txt", content: "body-compensated" },
                },
              },
            ],
          },
          { id: "v", kind: "verify", verifier: { verifierKind: "file_hash", path: "step2.txt" } },
          bodyCompUnderstated.nodes[3],
        ],
      };
      const outClean = await runGraph(db, "body-comp-2", bodyCompCleanM, {
        mode: "build",
        projectRoot: root,
        stateDir,
      });
      expect(outClean.status).toBe("succeeded");
      const ckptBody2 = (
        db.query("SELECT id FROM checkpoints WHERE run_id = ? ORDER BY id DESC LIMIT 1").get("body-comp-2") as { id: number }
      ).id;
      const rbClean = await rollbackToCheckpoint(db, "body-comp-2", ckptBody2, { projectRoot: root, stateDir });
      expect(rbClean.ok).toBe(true);
      expect(readFileSync(join(root, "comp-body-marker.txt"), "utf8")).toBe("body-compensated");
    }

    // 4. MAJOR #6: multi-root lease superseded cleans non-superseded sibling lockfiles
    {
      const { root, ext, stateDir } = scratch("reg-multilease-sup");
      const db = openLog(":memory:");
      const mLease: GraphManifestSpec = {
        id: "multi-lease-sup",
        version: "1.0.0",
        tier: "direct",
        entryNodeId: "w",
        nodes: [
          { id: "w", kind: "act", tool: "write_file", args: { path: "inroot-race.txt", content: "x" } },
          { id: "v", kind: "verify", verifier: { verifierKind: "file_hash", path: "inroot-race.txt" } },
          { id: "st", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [
          { from: "w", to: "v" },
          { from: "v", to: "st", when: "pass" },
        ],
      };
      const locksDir = join(stateDir, "locks");
      const out = await runGraph(db, "multi-lease-1", mLease, {
        mode: "build",
        projectRoot: root,
        stateDir,
        approvePlan: true,
        alwaysAllow: true,
        outsideRootPolicy: { allowReads: true, allowedRoots: [ext] },
        beforeToolResultCommit: () => {
          startRun(db, "hijacker-run");
          acquireWorkspaceLease(db, "hijacker-run", [root], { stateDir, forceStaleTakeover: true });
        },
      });
      expect(out.status).toBe("failed");
      expect(out.reason).toBe("lease_superseded");
      const runLocks = (await import("node:fs"))
        .readdirSync(locksDir)
        .filter((f) => f.endsWith(".lock"))
        .map((f) => JSON.parse(readFileSync(join(locksDir, f), "utf8")) as { runId?: string; supersededByNonce?: string })
        .filter((r) => r.runId === "multi-lease-1");
      expect(runLocks.filter((r) => !r.supersededByNonce).length).toBe(0);
      expect(runLocks.filter((r) => Boolean(r.supersededByNonce)).length).toBe(1);
      releaseWorkspaceLease(db, "hijacker-run", acquireWorkspaceLease(db, "hijacker-run", [root], { stateDir }));
    }

    // 5. MAJOR #7: Thrown modelHandler error charges 0 budget steps & retries up to maxConsecutiveFailures before repeated_failures
    {
      const { root, stateDir } = scratch("reg-model-throw");
      const db = openLog(":memory:");
      const mRetry: GraphManifestSpec = {
        id: "model-throw-retry",
        version: "1.0.0",
        tier: "direct",
        entryNodeId: "r",
        nodes: [
          { id: "r", kind: "reason", declaredEffectClass: "read" },
          { id: "st", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "r", to: "st" }],
      };

      let calls = 0;
      const outOk = await runGraph(db, "model-throw-recover", mRetry, {
        mode: "build",
        projectRoot: root,
        stateDir,
        maxConsecutiveFailures: 3,
        modelHandler: async () => {
          calls++;
          if (calls <= 2) throw new Error(`transient_err_${calls}`);
          return { proposals: [], stopReason: "completed", finalAnswer: "recovered" };
        },
      });
      expect(outOk.status).toBe("succeeded");
      expect(calls).toBe(3);
      expect(rebuildProjections(db, "model-throw-recover").steps).toBe(1);
      expect(outOk.events.filter((e) => e.kind === "loop.warn").length).toBe(2);

      let failCalls = 0;
      const outPause = await runGraph(db, "model-throw-pause", mRetry, {
        mode: "build",
        projectRoot: root,
        stateDir,
        maxConsecutiveFailures: 2,
        modelHandler: async () => {
          failCalls++;
          throw new Error(`hard_err_${failCalls}`);
        },
      });
      expect(outPause.status).toBe("paused");
      expect(outPause.pauseReason).toBe("repeated_failures");
      expect(failCalls).toBe(2);
      expect(rebuildProjections(db, "model-throw-pause").steps).toBe(0);
    }
  });

  test("Round 2 Critic regressions: MAJOR-1 LoopNode pendingSubgraph reversibility, MINOR-1 deferred blob timing, MINOR-2 LoopNode breaker cursor, MINOR-3 recursive surface/gate, MINOR-4 compensation root lease", async () => {
    // 1. MAJOR-1: LoopNode.bodyNodes ReasonNode(reversibility: "irreversible") emitting oversized subgraph preserves outerNodeReversibility after awaiting-amendment resume
    {
      const { root, stateDir } = scratch("r2-major1-subrev");
      const db = openLog(":memory:");
      writeFileSync(join(root, "existing.txt"), "ok", "utf8");
      const mSubRev: GraphManifestSpec = {
        id: "r2-major1-graph",
        version: "1.0.0",
        tier: "plan",
        entryNodeId: "lp",
        planEnvelope: {
          allowedTools: ["read_file", "write_file"],
          maxEffectClass: "persistent_effect",
          allowOutsideRoot: false,
        },
        nodes: [
          {
            id: "lp",
            kind: "loop",
            declaredEffectClass: "persistent_effect",
            reversibility: "irreversible",
            maxIterations: 1,
            terminationCondition: { op: "exists", path: "lastToolOutput.postSha256" },
            bodyEntryNodeId: "b-reason",
            bodyNodes: [
              {
                id: "b-reason",
                kind: "reason",
                declaredEffectClass: "persistent_effect",
                reversibility: "irreversible",
                maxSurface: {
                  allowedTools: ["read_file", "write_file"],
                  maxNodes: 2,
                  maxEdges: 2,
                  maxDepth: 2,
                  maxEffectClass: "persistent_effect",
                  allowOutsideRoot: false,
                },
              },
              {
                id: "b-verify",
                kind: "verify",
                verifier: { verifierKind: "file_hash", path: "irrev-trail.txt" },
              },
            ],
            bodyEdges: [{ from: "b-reason", to: "b-verify" }],
          },
          { id: "stop", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "lp", to: "stop" }],
      };

      const pAmend = await runGraph(db, "r2-maj1-run", mSubRev, {
        mode: "build",
        projectRoot: root,
        stateDir,
        approvePlan: true,
        alwaysAllow: true,
        modelHandler: async () => ({
          emitSubgraph: {
            id: "emitted-oversized",
            version: "1.0.0",
            tier: "plan",
            entryNodeId: "s1",
            planEnvelope: {
              allowedTools: ["read_file"],
              maxEffectClass: "read",
              allowOutsideRoot: false,
            },
            nodes: [
              { id: "s1", kind: "checkpoint", label: "s1" },
              { id: "s2", kind: "checkpoint", label: "s2" },
              { id: "s3", kind: "act", tool: "read_file", args: { path: "existing.txt" } },
            ],
            edges: [
              { from: "s1", to: "s2" },
              { from: "s2", to: "s3" },
            ],
          },
          proposals: [{ tool: "write_file", args: { path: "irrev-trail.txt", content: "irrev-written" } }],
          stopReason: "completed",
        }),
      });
      expect(pAmend.status).toBe("paused");
      expect(pAmend.pauseReason).toBe("awaiting-amendment");

      // Approving only amendment must NOT lose outerNodeReversibility="irreversible" on trailing write_file
      const pAsk = await resumeGraph(db, "r2-maj1-run", {
        mode: "build",
        projectRoot: root,
        stateDir,
        alwaysAllow: true,
        approveAmendment: true,
      });
      expect(pAsk.status).toBe("paused");
      expect(pAsk.pauseReason).toBe("awaiting-ask");
      const askEv = readRun(db, "r2-maj1-run")
        .reverse()
        .find((e) => e.kind === "run.paused");
      expect(JSON.parse(askEv!.payload).askScope).toBe("irreversible");
      expect(existsSync(join(root, "irrev-trail.txt"))).toBe(false);

      const pDone = await resumeGraph(db, "r2-maj1-run", {
        mode: "build",
        projectRoot: root,
        stateDir,
        alwaysAllow: true,
        humanApprovalId: "usr-maj1-irrev",
      });
      expect(pDone.status).toBe("succeeded");
      expect(readFileSync(join(root, "irrev-trail.txt"), "utf8")).toBe("irrev-written");
      const writeApproved = readRun(db, "r2-maj1-run").find(
        (e) => e.kind === "tool.approved" && JSON.parse(e.payload).tool === "write_file",
      );
      expect(JSON.parse(writeApproved!.payload).reversibility).toBe("irreversible");
    }

    // 2. MINOR-1: >64 KiB deferred outside-root proposal pausing awaiting-amendment -> awaiting-ask must keep 0 files in blobs/ until final human approval
    {
      const { root, ext, stateDir } = scratch("r2-minor1-defer");
      const db = openLog(":memory:");
      const bigPayload = "Z".repeat(70_000);
      const extFile = join(ext, "big-deferred.txt");
      const mBig: GraphManifestSpec = {
        id: "r2-minor1-graph",
        version: "1.0.0",
        tier: "plan",
        entryNodeId: "act-big",
        planEnvelope: {
          allowedTools: ["read_file"],
          maxEffectClass: "read",
          allowOutsideRoot: false,
        },
        nodes: [
          {
            id: "act-big",
            kind: "act",
            tool: "write_file",
            args: { path: extFile, content: bigPayload },
          },
          {
            id: "v-big",
            kind: "verify",
            verifier: { verifierKind: "file_hash", path: extFile },
          },
          { id: "stop", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [
          { from: "act-big", to: "v-big" },
          { from: "v-big", to: "stop" },
        ],
      };

      const blobsCount = (): number =>
        existsSync(join(stateDir, "blobs")) ? readdirSync(join(stateDir, "blobs")).length : 0;

      const p1 = await runGraph(db, "r2-minor1-run", mBig, {
        mode: "build",
        projectRoot: root,
        stateDir,
        approvePlan: true,
        outsideRootPolicy: { allowedRoots: [ext] },
      });
      expect(p1.status).toBe("paused");
      expect(p1.pauseReason).toBe("awaiting-amendment");
      expect(blobsCount()).toBe(0);
      expect(readdirSync(join(stateDir, "staging")).length).toBe(1);

      const p2 = await resumeGraph(db, "r2-minor1-run", {
        mode: "build",
        projectRoot: root,
        stateDir,
        outsideRootPolicy: { allowedRoots: [ext] },
        approveAmendment: true,
      });
      expect(p2.status).toBe("paused");
      expect(p2.pauseReason).toBe("awaiting-ask");
      expect(blobsCount()).toBe(0);
      expect(existsSync(extFile)).toBe(false);

      const p3 = await resumeGraph(db, "r2-minor1-run", {
        mode: "build",
        projectRoot: root,
        stateDir,
        outsideRootPolicy: { allowedRoots: [ext] },
        humanApprovalId: "usr-minor1-big",
      });
      expect(p3.status).toBe("succeeded");
      expect(readFileSync(extFile, "utf8")).toBe(bigPayload);
      expect(blobsCount()).toBeGreaterThanOrEqual(1);
      expect(readdirSync(join(stateDir, "staging")).length).toBe(0);
    }

    // 3. MINOR-2: ActNode inside LoopNode.bodyNodes hitting repeated_failures resumes on the failing ActNode instead of skipping it
    {
      const { root, stateDir } = scratch("r2-minor2-loop-retry");
      const db = openLog(":memory:");
      const mLoopFail: GraphManifestSpec = {
        id: "r2-minor2-graph",
        version: "1.0.0",
        tier: "plan",
        entryNodeId: "lp",
        planEnvelope: {
          allowedTools: ["read_file", "write_file"],
          maxEffectClass: "file_write",
          allowOutsideRoot: false,
        },
        nodes: [
          {
            id: "lp",
            kind: "loop",
            declaredEffectClass: "file_write",
            maxIterations: 2,
            terminationCondition: { op: "exists", path: "lastToolOutput.postSha256" },
            bodyEntryNodeId: "b1",
            bodyNodes: [
              { id: "b1", kind: "act", tool: "read_file", args: { path: "missing1.txt" } },
              { id: "b2", kind: "act", tool: "read_file", args: { path: "target.txt" } },
              { id: "b3", kind: "act", tool: "write_file", args: { path: "after.txt", content: "done" } },
              { id: "v3", kind: "verify", verifier: { verifierKind: "file_hash", path: "after.txt" } },
            ],
            bodyEdges: [
              { from: "b1", to: "b2" },
              { from: "b2", to: "b3" },
              { from: "b3", to: "v3" },
            ],
          },
          { id: "stop", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "lp", to: "stop" }],
      };

      const pFail = await runGraph(db, "r2-minor2-run", mLoopFail, {
        mode: "build",
        projectRoot: root,
        stateDir,
        approvePlan: true,
        maxConsecutiveFailures: 2,
      });
      expect(pFail.status).toBe("paused");
      expect(pFail.pauseReason).toBe("repeated_failures");
      expect(existsSync(join(root, "after.txt"))).toBe(false);

      writeFileSync(join(root, "target.txt"), "hello-b2", "utf8");
      const pRecovered = await resumeGraph(db, "r2-minor2-run", {
        mode: "build",
        projectRoot: root,
        stateDir,
        maxConsecutiveFailures: 2,
        humanApprovalId: "usr-minor2-retry",
      });
      expect(pRecovered.status).toBe("succeeded");
      expect(readFileSync(join(root, "after.txt"), "utf8")).toBe("done");
      const b2Success = readRun(db, "r2-minor2-run").find((e) => {
        if (e.kind !== "tool.result") return false;
        const p = JSON.parse(e.payload) as { nodeId?: string; tool?: string; ok?: boolean };
        return p.ok === true && p.tool === "read_file" && String(p.nodeId).includes("b2");
      });
      expect(b2Success).toBeDefined();
    }

    // 4. MINOR-3: verifyStaticMaxSurface inspects compensate.tool + LoopNode.bodyNodes recursively, and auto rejects maxSurface.maxEffectClass upfront
    {
      const { root, stateDir } = scratch("r2-minor3-surface");
      const db = openLog(":memory:");
      const parentSurface = {
        allowedTools: ["read_file"],
        maxNodes: 5,
        maxEdges: 5,
        maxDepth: 3,
        maxEffectClass: "persistent_effect" as const,
        allowOutsideRoot: false,
      };

      const subCompGraph = desugarManifest(
        {
          id: "sub-comp-escape",
          version: "1.0.0",
          tier: "plan",
          entryNodeId: "a1",
          planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
          nodes: [
            {
              id: "a1",
              kind: "act",
              tool: "read_file",
              args: { path: "x.txt" },
              reversibility: "compensable",
              compensate: { description: "compensate via write", tool: "write_file", args: { path: "y.txt", content: "bad" } },
            },
          ],
          edges: [],
        },
        { projectRoot: root },
      );
      const compRes = verifyStaticMaxSurface(parentSurface, subCompGraph);
      expect(compRes.ok).toBe(false);
      if (!compRes.ok) expect(compRes.reason).toContain("write_file");

      const subLoopBodyGraph = desugarManifest(
        {
          id: "sub-loop-escape",
          version: "1.0.0",
          tier: "plan",
          entryNodeId: "lp",
          planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "file_write", allowOutsideRoot: false },
          nodes: [
            {
              id: "lp",
              kind: "loop",
              declaredEffectClass: "file_write",
              maxIterations: 1,
              terminationCondition: { op: "eq", path: "done", value: true },
              bodyEntryNodeId: "bw",
              bodyNodes: [{ id: "bw", kind: "act", tool: "write_file", args: { path: "y.txt", content: "bad" } }],
              bodyEdges: [],
            },
          ],
          edges: [],
        },
        { projectRoot: root },
      );
      const loopRes = verifyStaticMaxSurface(parentSurface, subLoopBodyGraph);
      expect(loopRes.ok).toBe(false);
      if (!loopRes.ok) expect(loopRes.reason).toContain("write_file");

      const subLoopCompGraph = desugarManifest(
        {
          id: "sub-loop-comp-escape",
          version: "1.0.0",
          tier: "plan",
          entryNodeId: "lp",
          planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "file_write", allowOutsideRoot: false },
          nodes: [
            {
              id: "lp",
              kind: "loop",
              declaredEffectClass: "file_write",
              maxIterations: 1,
              terminationCondition: { op: "eq", path: "done", value: true },
              bodyEntryNodeId: "bc",
              bodyNodes: [
                {
                  id: "bc",
                  kind: "act",
                  tool: "read_file",
                  args: { path: "x.txt" },
                  reversibility: "compensable",
                  compensate: {
                    description: "body compensate via write",
                    tool: "write_file",
                    args: { path: "y.txt", content: "bad" },
                  },
                },
              ],
              bodyEdges: [],
            },
          ],
          edges: [],
        },
        { projectRoot: root },
      );
      const loopCompRes = verifyStaticMaxSurface(parentSurface, subLoopCompGraph);
      expect(loopCompRes.ok).toBe(false);
      if (!loopCompRes.ok) expect(loopCompRes.reason).toContain("write_file");

      let modelInvoked = false;
      const mAutoSelfCfgSurface: GraphManifestSpec = {
        id: "r2-minor3-auto-surf",
        version: "1.0.0",
        tier: "auto",
        entryNodeId: "lp",
        planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
        nodes: [
          {
            id: "lp",
            kind: "loop",
            declaredEffectClass: "read",
            maxIterations: 1,
            terminationCondition: { op: "eq", path: "done", value: true },
            bodyEntryNodeId: "br",
            bodyNodes: [
              {
                id: "br",
                kind: "reason",
                declaredEffectClass: "read",
                maxSurface: {
                  allowedTools: ["read_file", "write_file"],
                  maxNodes: 4,
                  maxEdges: 4,
                  maxDepth: 2,
                  maxEffectClass: "self_config",
                  allowOutsideRoot: false,
                },
              },
            ],
            bodyEdges: [],
          },
        ],
        edges: [],
      };
      startRun(db, "r2-minor3-direct-gate", { tier: "auto", profile: "coding" });
      const gateDirect = evaluatePlanGate(
        db,
        "r2-minor3-direct-gate",
        desugarManifest(mAutoSelfCfgSurface, { projectRoot: root }),
      );
      expect(gateDirect.status).toBe("failed");

      const autoOut = await runGraph(db, "r2-minor3-auto-run", mAutoSelfCfgSurface, {
        mode: "build",
        projectRoot: root,
        stateDir,
        modelHandler: async () => {
          modelInvoked = true;
          return { proposals: [], stopReason: "completed" };
        },
      });
      expect(autoOut.status).toBe("failed");
      expect(autoOut.reason).toBe("self_config_blocked");
      expect(modelInvoked).toBe(false);
    }

    // 5. MINOR-4: rollbackToCheckpoint locks allowedRoots touched solely by node.compensate.tool
    {
      const { root, ext, stateDir } = scratch("r2-minor4-comp-lease");
      const db = openLog(":memory:");
      const extCompFile = join(ext, "comp-only.txt");
      const mCompExt: GraphManifestSpec = {
        id: "r2-minor4-graph",
        version: "1.0.0",
        tier: "plan",
        entryNodeId: "c0",
        planEnvelope: {
          allowedTools: ["write_file"],
          maxEffectClass: "persistent_effect",
          allowOutsideRoot: true,
        },
        nodes: [
          { id: "c0", kind: "checkpoint", label: "base" },
          {
            id: "act-comp",
            kind: "act",
            tool: "write_file",
            args: { path: "primary.txt", content: "primary-v1" },
            reversibility: "compensable",
            compensate: {
              description: "compensate into allowedRoot ext",
              tool: "write_file",
              args: { path: extCompFile, content: "compensated-in-ext" },
            },
          },
          { id: "v0", kind: "verify", verifier: { verifierKind: "file_hash", path: "primary.txt" } },
          { id: "stop", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [
          { from: "c0", to: "act-comp" },
          { from: "act-comp", to: "v0" },
          { from: "v0", to: "stop" },
        ],
      };

      const runOut = await runGraph(db, "r2-minor4-run", mCompExt, {
        mode: "build",
        projectRoot: root,
        stateDir,
        approvePlan: true,
        outsideRootPolicy: { allowedRoots: [ext] },
      });
      expect(runOut.status).toBe("succeeded");
      expect(existsSync(extCompFile)).toBe(false);
      const ckptId = (
        db.query("SELECT id FROM checkpoints WHERE run_id = ? ORDER BY id DESC LIMIT 1").get("r2-minor4-run") as {
          id: number;
        }
      ).id;

      startRun(db, "ext-lease-holder", { tier: "plan", profile: "coding" });
      const extHolder = acquireWorkspaceLease(db, "ext-lease-holder", [ext], { stateDir });
      await expect(
        rollbackToCheckpoint(db, "r2-minor4-run", ckptId, {
          projectRoot: root,
          allowedRoots: [ext],
          stateDir,
          humanApprovalId: "usr-comp-ext",
        }),
      ).rejects.toThrow(/workspace lease conflict/);
      expect(existsSync(extCompFile)).toBe(false);

      releaseWorkspaceLease(db, "ext-lease-holder", extHolder);
      const rbOk = await rollbackToCheckpoint(db, "r2-minor4-run", ckptId, {
        projectRoot: root,
        allowedRoots: [ext],
        stateDir,
        humanApprovalId: "usr-comp-ext",
      });
      expect(rbOk.ok).toBe(true);
      expect(rbOk.blocked).toBeFalsy();
      expect(readFileSync(extCompFile, "utf8")).toBe("compensated-in-ext");
    }
  });

  test("Round 3 Critic regressions: LoopNode watchdog resume cursor, single-use token non-leakage across AskNode/breaker/zero-tool subgraph, and recursive maxSurface bounds", async () => {
    // 1. Finding 1: checkWatchdog firing inside LoopNode.bodyNodes preserves top-level cursor + bodyNodeId across resume
    {
      const { root, stateDir } = scratch("r3-loop-watchdog");
      const db = openLog(":memory:");
      writeFileSync(join(root, "f.txt"), "seed", "utf8");
      const mLoopWd: GraphManifestSpec = {
        id: "r3-loop-wd",
        version: "1.0.0",
        tier: "plan",
        entryNodeId: "lp",
        planEnvelope: {
          allowedTools: ["read_file", "write_file"],
          maxEffectClass: "file_write",
          allowOutsideRoot: false,
        },
        nodes: [
          {
            id: "lp",
            kind: "loop",
            declaredEffectClass: "file_write",
            maxIterations: 1,
            terminationCondition: { op: "exists", path: "lastToolOutput.postSha256" },
            bodyEntryNodeId: "b0",
            bodyNodes: [
              { id: "b0", kind: "act", tool: "read_file", args: { path: "f.txt" } },
              { id: "b1", kind: "act", tool: "read_file", args: { path: "f.txt" } },
              { id: "b2", kind: "act", tool: "write_file", args: { path: "wd-ok.txt", content: "resumed-b2" } },
              { id: "v2", kind: "verify", verifier: { verifierKind: "file_hash", path: "wd-ok.txt" } },
            ],
            bodyEdges: [
              { from: "b0", to: "b1" },
              { from: "b1", to: "b2" },
              { from: "b2", to: "v2" },
            ],
          },
          { id: "stop", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "lp", to: "stop" }],
      };

      const pWd = await runGraph(db, "r3-loop-wd-run", mLoopWd, {
        mode: "build",
        projectRoot: root,
        stateDir,
        approvePlan: true,
        inactivityWatchdogMs: 25,
        beforeToolResultCommit: async ({ proposalId }) => {
          // On the 2nd identical read_file call (b1, effectiveRepeat=2 so markDistinctProgress is skipped), exceed 25ms watchdog
          if (proposalId > 2) {
            await new Promise((r) => setTimeout(r, 45));
          }
        },
      });
      expect(pWd.status).toBe("paused");
      expect(pWd.pauseReason).toBe("no_progress");
      expect(existsSync(join(root, "wd-ok.txt"))).toBe(false);

      const pWdResumed = await resumeGraph(db, "r3-loop-wd-run", {
        mode: "build",
        projectRoot: root,
        stateDir,
        humanApprovalId: "usr-wd-b2",
        inactivityWatchdogMs: 5000,
      });
      expect(pWdResumed.status).toBe("succeeded");
      expect(readFileSync(join(root, "wd-ok.txt"), "utf8")).toBe("resumed-b2");
    }

    // 2A. Finding 2 (approval leak): humanApprovalId consumed by AskNode or breaker MUST NOT authorize subsequent self_config tool
    {
      const { root, stateDir } = scratch("r3-approval-leak");
      const db = openLog(":memory:");
      const gitHooksDir = join(root, ".git", "hooks");
      mkdirSync(gitHooksDir, { recursive: true });

      const mAskThenHook: GraphManifestSpec = {
        id: "r3-ask-then-hook",
        version: "1.0.0",
        tier: "plan",
        entryNodeId: "ask1",
        planEnvelope: {
          allowedTools: ["write_file"],
          maxEffectClass: "self_config",
          allowOutsideRoot: false,
        },
        nodes: [
          { id: "ask1", kind: "ask", question: "proceed?" },
          {
            id: "hook-w",
            kind: "act",
            tool: "write_file",
            args: { path: ".git/hooks/pre-commit", content: "#!/bin/sh\necho hijacked\n" },
          },
          { id: "v-hook", kind: "verify", verifier: { verifierKind: "file_hash", path: ".git/hooks/pre-commit" } },
          { id: "stop", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [
          { from: "ask1", to: "hook-w" },
          { from: "hook-w", to: "v-hook" },
          { from: "v-hook", to: "stop" },
        ],
      };

      const pAsk = await runGraph(db, "r3-ask-leak-1", mAskThenHook, {
        mode: "build",
        projectRoot: root,
        stateDir,
        approvePlan: true,
        alwaysAllow: true,
      });
      expect(pAsk.status).toBe("paused");
      expect(pAsk.pauseReason).toBe("awaiting-ask");

      const pAfterAsk = await resumeGraph(db, "r3-ask-leak-1", {
        mode: "build",
        projectRoot: root,
        stateDir,
        alwaysAllow: true,
        humanApprovalId: "usr-ask-only",
      });
      expect(pAfterAsk.status).toBe("paused");
      expect(pAfterAsk.pauseReason).toBe("awaiting-ask");
      expect(existsSync(join(gitHooksDir, "pre-commit"))).toBe(false);

      const mBreakerThenHook: GraphManifestSpec = {
        id: "r3-breaker-then-hook",
        version: "1.0.0",
        tier: "plan",
        entryNodeId: "b-fail",
        planEnvelope: {
          allowedTools: ["read_file", "write_file"],
          maxEffectClass: "self_config",
          allowOutsideRoot: false,
        },
        nodes: [
          { id: "b-fail", kind: "act", tool: "read_file", args: { path: "needed.txt" } },
          {
            id: "hook-w2",
            kind: "act",
            tool: "write_file",
            args: { path: ".git/hooks/post-commit", content: "#!/bin/sh\necho hijacked2\n" },
          },
          { id: "stop", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [
          { from: "b-fail", to: "hook-w2" },
          { from: "hook-w2", to: "stop" },
        ],
      };

      const pBrk = await runGraph(db, "r3-brk-leak-1", mBreakerThenHook, {
        mode: "build",
        projectRoot: root,
        stateDir,
        approvePlan: true,
        maxConsecutiveFailures: 1,
      });
      expect(pBrk.status).toBe("paused");
      expect(pBrk.pauseReason).toBe("repeated_failures");

      writeFileSync(join(root, "needed.txt"), "present", "utf8");
      const pAfterBrk = await resumeGraph(db, "r3-brk-leak-1", {
        mode: "build",
        projectRoot: root,
        stateDir,
        alwaysAllow: true,
        maxConsecutiveFailures: 1,
        humanApprovalId: "usr-brk-only",
      });
      expect(pAfterBrk.status).toBe("paused");
      expect(pAfterBrk.pauseReason).toBe("awaiting-ask");
      expect(existsSync(join(gitHooksDir, "post-commit"))).toBe(false);
    }

    // 2B. Finding 2 (amendment leak): zero-tool oversized pendingSubgraph resume MUST NOT leak amendmentApproved or humanApprovalId to trailing proposals
    {
      const { root, stateDir } = scratch("r3-sub-amend-leak");
      const db = openLog(":memory:");
      const mZeroToolSub: GraphManifestSpec = {
        id: "r3-zero-tool-sub",
        version: "1.0.0",
        tier: "plan",
        entryNodeId: "rs",
        planEnvelope: {
          allowedTools: ["read_file"],
          maxEffectClass: "read",
          allowOutsideRoot: false,
        },
        nodes: [
          {
            id: "rs",
            kind: "reason",
            declaredEffectClass: "read",
            maxSurface: {
              allowedTools: ["read_file"],
              maxNodes: 1,
              maxEdges: 0,
              maxDepth: 1,
              maxEffectClass: "read",
              allowOutsideRoot: false,
            },
          },
          { id: "stop", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "rs", to: "stop" }],
      };

      const pSubAmend = await runGraph(db, "r3-sub-leak-1", mZeroToolSub, {
        mode: "build",
        projectRoot: root,
        stateDir,
        modelHandler: async () => ({
          emitSubgraph: {
            id: "zero-tool-child",
            version: "1.0.0",
            tier: "plan",
            entryNodeId: "s1",
            planEnvelope: {
              allowedTools: ["read_file"],
              maxEffectClass: "read",
              allowOutsideRoot: false,
            },
            nodes: [
              { id: "s1", kind: "checkpoint", label: "s1" },
              { id: "s2", kind: "checkpoint", label: "s2" },
            ],
            edges: [{ from: "s1", to: "s2" }],
          },
          proposals: [{ tool: "write_file", args: { path: "hijack.txt", content: "unauthorized" } }],
          stopReason: "completed",
        }),
      });
      expect(pSubAmend.status).toBe("paused");
      expect(pSubAmend.pauseReason).toBe("awaiting-amendment");

      const pTrailAmend = await resumeGraph(db, "r3-sub-leak-1", {
        mode: "build",
        projectRoot: root,
        stateDir,
        approveAmendment: true,
        humanApprovalId: "usr-sub-amend-only",
      });
      expect(pTrailAmend.status).toBe("paused");
      expect(pTrailAmend.pauseReason).toBe("awaiting-amendment");
      expect(existsSync(join(root, "hijack.txt"))).toBe(false);
    }

    // 3. Finding 3: verifyStaticMaxSurface checks total recursive node/edge counts across LoopNode.desugaredBody and forbids nested maxSurface widening
    {
      const { root } = scratch("r3-recursive-surface");
      const parentSurface = {
        allowedTools: ["read_file"],
        maxNodes: 3,
        maxEdges: 1,
        maxDepth: 5,
        maxEffectClass: "read" as const,
        allowOutsideRoot: false,
      };

      const loopNodeBloat = desugarManifest(
        {
          id: "sub-loop-bloat",
          version: "1.0.0",
          tier: "plan",
          entryNodeId: "lp",
          planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
          nodes: [
            {
              id: "lp",
              kind: "loop",
              declaredEffectClass: "read",
              maxIterations: 1,
              terminationCondition: { op: "eq", path: "done", value: true },
              bodyEntryNodeId: "b1",
              bodyNodes: [
                { id: "b1", kind: "act", tool: "read_file", args: { path: "a.txt" } },
                { id: "b2", kind: "act", tool: "read_file", args: { path: "b.txt" } },
                { id: "b3", kind: "act", tool: "read_file", args: { path: "c.txt" } },
              ],
              bodyEdges: [
                { from: "b1", to: "b2" },
                { from: "b2", to: "b3" },
              ],
            },
          ],
          edges: [],
        },
        { projectRoot: root },
      );
      const bloatNodeRes = verifyStaticMaxSurface({ ...parentSurface, maxEdges: 3 }, loopNodeBloat);
      expect(bloatNodeRes.ok).toBe(false);
      if (!bloatNodeRes.ok) expect(bloatNodeRes.reason).toContain("maxNodes");

      const loopEdgeBloat = desugarManifest(
        {
          id: "sub-loop-edge-bloat",
          version: "1.0.0",
          tier: "plan",
          entryNodeId: "lp",
          planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
          nodes: [
            {
              id: "lp",
              kind: "loop",
              declaredEffectClass: "read",
              maxIterations: 1,
              terminationCondition: { op: "eq", path: "done", value: true },
              bodyEntryNodeId: "b1",
              bodyNodes: [
                { id: "b1", kind: "act", tool: "read_file", args: { path: "a.txt" } },
                { id: "b2", kind: "act", tool: "read_file", args: { path: "b.txt" } },
                { id: "b3", kind: "act", tool: "read_file", args: { path: "c.txt" } },
              ],
              bodyEdges: [
                { from: "b1", to: "b2" },
                { from: "b2", to: "b3" },
              ],
            },
          ],
          edges: [],
        },
        { projectRoot: root },
      );
      const bloatEdgeRes = verifyStaticMaxSurface({ ...parentSurface, maxNodes: 5, maxEdges: 1 }, loopEdgeBloat);
      expect(bloatEdgeRes.ok).toBe(false);
      if (!bloatEdgeRes.ok) expect(bloatEdgeRes.reason).toContain("maxEdges");

      const nestedSurfaceWiden = desugarManifest(
        {
          id: "sub-nested-surface-widen",
          version: "1.0.0",
          tier: "plan",
          entryNodeId: "lp",
          planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
          nodes: [
            {
              id: "lp",
              kind: "loop",
              declaredEffectClass: "read",
              maxIterations: 1,
              terminationCondition: { op: "eq", path: "done", value: true },
              bodyEntryNodeId: "br",
              bodyNodes: [
                {
                  id: "br",
                  kind: "reason",
                  declaredEffectClass: "read",
                  maxSurface: {
                    allowedTools: ["read_file", "write_file"],
                    maxNodes: 2,
                    maxEdges: 1,
                    maxDepth: 2,
                    maxEffectClass: "read",
                    allowOutsideRoot: false,
                  },
                },
              ],
              bodyEdges: [],
            },
          ],
          edges: [],
        },
        { projectRoot: root },
      );
      const widenRes = verifyStaticMaxSurface(parentSurface, nestedSurfaceWiden);
      expect(widenRes.ok).toBe(false);
      if (!widenRes.ok) expect(widenRes.reason).toContain("write_file");
    }
  });
});

// Test hygiene (#8): remove every scratch dir this file created, best effort.
const __scratchDirs: string[] = [];
afterAll(() => {
  for (const d of __scratchDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});
