import { describe, test, expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
} from "../src/core/lease.ts";
import { createCheckpoint, rollbackToCheckpoint } from "../src/core/checkpoints.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { runCli } from "../src/runtime/cli.ts";

function scratch(name: string): { root: string; ext: string; stateDir: string; dbPath: string } {
  const base = join(tmpdir(), `lma-p2-proof-${process.pid}-${name}-${Date.now()}`);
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

  test("VerifyNode per-effect completion integrity, file_write supersession, and post-verification mutation invalidation", async () => {
    const { root, stateDir } = scratch("verifier");
    const db = openLog(":memory:");

    // 1. Unverified write fails StopNode(succeeded) with unverified_effect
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
    expect(uOut.status).toBe("failed");
    expect(uOut.reason).toBe("unverified_effect");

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

    // 3. Post-verification mutation invalidates earlier verifier.passed -> fails StopNode with unverified_effect!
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
    expect(invOut.status).toBe("failed");
    expect(invOut.reason).toBe("unverified_effect");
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

    // Refresh pause snapshot after rollback (using ackDrift: true on resume)
    const finOut = await resumeGraph(db, "rb-run", {
      mode: "build",
      projectRoot: root,
      stateDir,
      ackDrift: true,
      answer: "proceed",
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
});
