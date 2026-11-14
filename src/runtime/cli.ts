import { Database } from "bun:sqlite";
import { resolve } from "node:path";
import { budgetStatus, openLog, readRun, rebuildProjections } from "../core/event-log.ts";
import { createCheckpoint, rollbackToCheckpoint } from "../core/checkpoints.ts";
import { defaultStateDir } from "../core/state-dir.ts";
import { runSlice } from "../executor/executor.ts";
import { resumeGraph, runGraph } from "../graph/executor.ts";
import type { GraphManifestSpec } from "../graph/nodes.ts";
import { verifyCompletionIntegrity } from "../graph/verifier.ts";
import { SECRET_VALUE_PATTERNS, type EffectClass } from "../tools/contracts.ts";
import { tools } from "../tools/registry.ts";

export interface ReplayNodeSeed {
  nodeId: string;
  kind: string;
  nowMs: number;
  seed: number;
  seq: number;
}

export interface ReplayReport {
  runId: string;
  status: string;
  steps: number;
  tokens: number;
  estimatedCostUsd: number;
  eventCount: number;
  nodeSeeds: ReplayNodeSeed[];
  timeline: { seq: number; kind: string; actor: string; summary: string }[];
}

export function replayRun(db: Database, runId: string): ReplayReport {
  const events = readRun(db, runId);
  if (events.length === 0) {
    const runRow = db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string } | null;
    if (!runRow) throw new Error(`run not found: ${runId}`);
  }
  const rebuilt = rebuildProjections(db, runId);
  const nodeSeeds: ReplayNodeSeed[] = [];
  const timeline: ReplayReport["timeline"] = [];

  for (const e of events) {
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(e.payload) as Record<string, unknown>;
    } catch {}
    if (e.kind === "node.entered" && typeof parsed.nodeId === "string") {
      nodeSeeds.push({
        nodeId: parsed.nodeId,
        kind: String(parsed.kind ?? "unknown"),
        nowMs: typeof parsed.nowMs === "number" ? parsed.nowMs : 0,
        seed: typeof parsed.seed === "number" ? parsed.seed : 0,
        seq: e.seq,
      });
    }
    timeline.push({
      seq: e.seq,
      kind: e.kind,
      actor: e.actor,
      summary:
        typeof parsed.reason === "string"
          ? parsed.reason
          : typeof parsed.tool === "string"
            ? parsed.tool
            : typeof parsed.status === "string"
              ? parsed.status
              : e.kind,
    });
  }

  return {
    runId,
    status: rebuilt.status,
    steps: rebuilt.steps,
    tokens: rebuilt.tokens,
    estimatedCostUsd: rebuilt.cost,
    eventCount: events.length,
    nodeSeeds,
    timeline,
  };
}

export interface AuditReport {
  runId: string;
  ok: boolean;
  statusMatchesRebuild: boolean;
  countersMatchRebuild: boolean;
  tierAnnotationsValid: boolean;
  unconfirmedEffectsCount: number;
  secretSuspectCount: number;
  unredactedSecretsFound: number;
  completionIntegrityOk: boolean;
  findings: string[];
}

const TIER_ALLOWED_EFFECT_CLASSES: Readonly<Record<string, ReadonlySet<EffectClass>>> = Object.freeze({
  read: new Set<EffectClass>(["read"]),
  write: new Set<EffectClass>(["file_write", "git_commit", "self_config"]),
  spawn: new Set<EffectClass>(["process_spawn", "spawn"]),
  network: new Set<EffectClass>(["network_call", "external_service"]),
  gui: new Set<EffectClass>(["gui_action"]),
  opaque: new Set<EffectClass>(["opaque"]),
  config: new Set<EffectClass>(["self_config"]),
  persistent: new Set<EffectClass>(["persistent_effect"]),
});

export function auditRun(db: Database, runId: string, stateDir?: string): AuditReport {
  const runRow = db.query("SELECT status, tier, profile FROM runs WHERE id = ?").get(runId) as {
    status: string;
    tier: string;
    profile: string;
  } | null;
  if (!runRow) throw new Error(`run not found: ${runId}`);

  const events = readRun(db, runId);
  const rebuilt = rebuildProjections(db, runId);
  const budget = budgetStatus(db, runId);
  const findings: string[] = [];

  const statusMatchesRebuild = runRow.status === rebuilt.status;
  if (!statusMatchesRebuild) {
    findings.push(`runs.status (${runRow.status}) != rebuilt status (${rebuilt.status})`);
  }

  const countersMatchRebuild =
    budget.stepsUsed === rebuilt.steps &&
    budget.tokensUsed === rebuilt.tokens &&
    Math.abs(budget.costUsed - rebuilt.cost) < 1e-9;
  if (!countersMatchRebuild) {
    findings.push(
      `budgets row (${budget.stepsUsed} steps, ${budget.tokensUsed} tok, ${budget.costUsed} usd) != rebuilt (${rebuilt.steps} steps, ${rebuilt.tokens} tok, ${rebuilt.cost} usd)`,
    );
  }

  let tierAnnotationsValid = true;
  let unconfirmedEffectsCount = 0;
  let secretSuspectCount = 0;
  let unredactedSecretsFound = 0;

  for (const [toolName, def] of Object.entries(tools)) {
    const allowedSet = TIER_ALLOWED_EFFECT_CLASSES[def.tier];
    const eff = def.effectClass ?? (def.tier === "read" ? "read" : "file_write");
    if (!allowedSet || !allowedSet.has(eff)) {
      tierAnnotationsValid = false;
      findings.push(`registered tool '${toolName}' has invalid tier=${def.tier} -> effectClass=${eff} mapping`);
    }
  }

  for (const e of events) {
    if (e.kind === "unconfirmed_effect") {
      unconfirmedEffectsCount++;
      findings.push(`unconfirmed_effect at seq=${e.seq}`);
    }
    if (e.kind === "secret.suspect") {
      secretSuspectCount++;
    }
    for (const re of SECRET_VALUE_PATTERNS) {
      re.lastIndex = 0;
      if (re.test(e.payload)) {
        unredactedSecretsFound++;
        findings.push(`unredacted secret pattern found in event seq=${e.seq}`);
      }
    }
    if (e.kind === "tool.approved") {
      try {
        const p = JSON.parse(e.payload) as { tool?: string; tier?: string; effectClass?: EffectClass };
        if (typeof p.tool === "string" && Object.prototype.hasOwnProperty.call(tools, p.tool)) {
          const def = tools[p.tool];
          if (p.tier && p.tier !== def.tier) {
            tierAnnotationsValid = false;
            findings.push(`tool.approved at seq=${e.seq} has mismatched tier ${p.tier} vs registry ${def.tier}`);
          }
          if (p.tier && p.effectClass) {
            const allowedSet = TIER_ALLOWED_EFFECT_CLASSES[p.tier];
            if (!allowedSet || !allowedSet.has(p.effectClass)) {
              tierAnnotationsValid = false;
              findings.push(`tool.approved at seq=${e.seq} has incompatible tier=${p.tier} and effectClass=${p.effectClass}`);
            }
          }
        }
      } catch {}
    }
  }

  const integrity = verifyCompletionIntegrity(db, runId, stateDir);
  const completionIntegrityOk = runRow.status === "succeeded" ? integrity.ok : true;
  if (!completionIntegrityOk && !integrity.ok) {
    findings.push(integrity.reason);
  }

  return {
    runId,
    ok:
      statusMatchesRebuild &&
      countersMatchRebuild &&
      tierAnnotationsValid &&
      unredactedSecretsFound === 0 &&
      completionIntegrityOk,
    statusMatchesRebuild,
    countersMatchRebuild,
    tierAnnotationsValid,
    unconfirmedEffectsCount,
    secretSuspectCount,
    unredactedSecretsFound,
    completionIntegrityOk,
    findings,
  };
}

export async function runCli(argv: string[]): Promise<{ exitCode: number; output: unknown }> {
  const args = [...argv];
  const getFlag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
    return undefined;
  };
  const hasFlag = (name: string): boolean => args.includes(name);

  const dbPath = getFlag("--db") ?? ":memory:";
  const stateDir = getFlag("--state-dir") ?? defaultStateDir();
  const projectRoot = resolve(getFlag("--project-root") ?? process.cwd());
  const cmd = args[0];

  const db = openLog(dbPath);
  try {
    if (cmd === "replay") {
      const runId = args[1];
      if (!runId) throw new Error("usage: cli.ts replay <runId> [--db path]");
      const report = replayRun(db, runId);
      return { exitCode: 0, output: report };
    }

    if (cmd === "audit") {
      const runId = args[1];
      if (!runId) throw new Error("usage: cli.ts audit <runId> [--db path]");
      const report = auditRun(db, runId, stateDir);
      return { exitCode: report.ok ? 0 : 1, output: report };
    }

    if (cmd === "checkpoint") {
      const runId = args[1];
      if (!runId) throw new Error("usage: cli.ts checkpoint <runId> [--label name] [--db path] [--state-dir dir]");
      const label = getFlag("--label");
      const ckpt = createCheckpoint(db, runId, {
        label,
        projectRoot,
        stateDir,
      });
      return { exitCode: 0, output: ckpt };
    }

    if (cmd === "rollback") {
      const runId = args[1];
      const ckptIdStr = args[2];
      if (!runId || !ckptIdStr) {
        throw new Error("usage: cli.ts rollback <runId> <ckptId> [--db path] [--state-dir dir] [--project-root dir]");
      }
      const res = await rollbackToCheckpoint(db, runId, Number(ckptIdStr), {
        projectRoot,
        stateDir,
      });
      return { exitCode: res.ok ? 0 : 1, output: res };
    }

    if (cmd === "resume") {
      const runId = args[1];
      if (!runId) throw new Error("usage: cli.ts resume <runId> [flags]");
      const approvePlan = hasFlag("--approve-plan");
      const approveAmendment = hasFlag("--approve-amendment");
      const ackDrift = hasFlag("--ack-drift");
      const notifyOnly = hasFlag("--notify-only");
      const grantStepsStr = getFlag("--grant-steps");
      const answer = getFlag("--answer");
      const humanApprovalId = getFlag("--approval-id") ?? (hasFlag("--approve-ask") ? `cli-approval-${Date.now()}` : undefined);

      const res = await resumeGraph(db, runId, {
        mode: (getFlag("--mode") as "plan" | "build") ?? "build",
        projectRoot,
        stateDir,
        approvePlan,
        approveAmendment,
        ackDrift,
        answer,
        humanApprovalId,
        budgetGrant: {
          ...(grantStepsStr !== undefined ? { grantSteps: Number(grantStepsStr) } : {}),
          ...(notifyOnly ? { notifyOnly: true } : {}),
        },
      });
      return { exitCode: res.status === "failed" ? 1 : 0, output: res };
    }

    if (cmd === "slice") {
      const runId = getFlag("--run-id") ?? `slice-${Date.now()}`;
      const tool = getFlag("--tool") ?? "read_file";
      const toolArgsRaw = getFlag("--args") ?? '{"path":"package.json"}';
      const parsedArgs = JSON.parse(toolArgsRaw) as Record<string, unknown>;
      const mode = (getFlag("--mode") as "plan" | "build") ?? "build";
      const def = tools[tool];

      if (def && def.tier !== "read") {
        const manifest: GraphManifestSpec = {
          id: `direct-${runId}`,
          version: "1.0.0",
          tier: "direct",
          entryNodeId: tool === "write_file" ? "act-1" : "node-1",
          nodes:
            tool === "write_file"
              ? [
                  { id: "act-1", kind: "act", tool, args: parsedArgs },
                  {
                    id: "verify-1",
                    kind: "verify",
                    verifier: { verifierKind: "file_hash", targetNodeId: "act-1" },
                  },
                  { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
                ]
              : [{ id: "node-1", kind: "act", tool, args: parsedArgs }],
          edges:
            tool === "write_file"
              ? [
                  { from: "act-1", to: "verify-1" },
                  { from: "verify-1", to: "stop-1", when: "pass" },
                ]
              : [],
        };
        const out = await runGraph(db, runId, manifest, {
          mode,
          projectRoot,
          stateDir,
        });
        return { exitCode: out.status === "succeeded" ? 0 : 1, output: out };
      }

      const out = runSlice(
        db,
        runId,
        { tool, args: parsedArgs },
        { mode, projectRoot, stateDir },
      );
      return { exitCode: out.outcome === "succeeded" ? 0 : 1, output: out };
    }

    throw new Error(`unknown cli command '${String(cmd)}': expected replay | audit | checkpoint | rollback | resume | slice`);
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2))
    .then(({ exitCode, output }) => {
      console.log(JSON.stringify(output, null, 2));
      process.exit(exitCode);
    })
    .catch((e) => {
      console.error(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
      process.exit(1);
    });
}
