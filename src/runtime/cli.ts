import { loadProjectRegistry } from "./cli-config.ts";
import type { ToolCatalog } from "../tools/catalog.ts";
import { defaultCatalog } from "../tools/catalog.ts";
import { requireSingleFlag } from "../core/cli-flags.ts";
import { openDatabase, type SqlDb as Database } from "../core/sqlite.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { budgetStatus, openLog, readRun, rebuildProjections } from "../core/event-log.ts";
import { verifyProjections } from "../core/projections.ts";
import { createCheckpoint, rollbackToCheckpoint } from "../core/checkpoints.ts";
import { defaultStateDir } from "../core/state-dir.ts";
import { markInside } from "../core/inside.ts";
import { check, setAlwaysAllow, type OutsideRootPolicy } from "../gateway/gateway.ts";
import { loadProjectPolicy } from "../gateway/policy.ts";
import { effectivePermissions } from "../gateway/permissions/effective.ts";
import { listGrants, revokeGrant } from "../gateway/grants.ts";
import { resumeGraph, runGraph } from "../graph/executor.ts";
import { buildDirectGraph, type GraphManifestSpec } from "../graph/nodes.ts";
import { verifyCompletionIntegrity } from "../graph/verifier.ts";
import { runCalibrateCommand } from "./calibrate-cmd.ts";
import { auditCache, type CacheAuditReport } from "./audit-cache.ts";
import { trustCliProject } from "./operator-setup.ts";
import { runPricingRefreshCommand, runPricingShowCommand } from "./pricing-cmd.ts";
import { pruneIndexes, removeProjectIndex } from "../index/prune.ts";
import { runPolicyCommand } from "./cli-policy.ts";
import { runProcsCommand } from "./cli-procs.ts";
import { resolveCliLiveOptions, warnIfProviderSwitched } from "./cli-live.ts";
import { resolveGraphRunSetup } from "./graph-run.ts";
import { runQuotaCommand } from "./quota-cmd.ts";
import { sanitizeCliText } from "./cli-sanitize.ts";
import { runClientsCommand } from "./clients-cmd.ts";
import { runConnectCommand, runDisconnectCommand } from "./connect-cmd.ts";
import { runMcpServeCommand } from "./mcp-serve/command.ts";
import { runOutsideCommand } from "./outside-cmd.ts";
import { runMcpCommand } from "./mcp-command.ts";
import { runSkillsTestCommand } from "./skills-test-cmd.ts";
import { runSkillsCommand } from "./skills-cmd.ts";
import { runUpdateCommand } from "./update/command.ts";
import { runExec } from "./exec/exec.ts";
import { runTuiCommand } from "./tui-cmd.ts";
import { runDoctorCommand, isEnvDoctorCommand } from "./doctor/cmd.ts";
import { isCheckpointSubcommand, runCheckpointCommand } from "./checkpoint-cmd.ts";
import { runSessionCommand } from "./session-cmd.ts";
import { runBisect } from "./bisect.ts";
import { runLand } from "./land.ts";
import { runRunDiff } from "./run-diff.ts";
import { runStoreCommand } from "./store-cmd.ts";
import { runDoctorEnvCommand } from "./doctor/env/runner.ts";
import { runServeCommand } from "../daemon/serve.ts";
import { withServeLog } from "./serve-log.ts";
import { recoverRestoreJournals, recoverRestoreJournalsForPath } from "../core/store/restore-startup.ts";
import { EFFECT_CLASS_RANK, SECRET_VALUE_PATTERNS, effectClassOf, type EffectClass, type ToolDef } from "../tools/contracts.ts";
import { REWRITE_KINDS } from "../core/transcript.ts";
import { effectiveCodeGraph } from "../config/code-graph-config.ts";
import { resumeCodeGraphOpts } from "./resume-code-graph.ts";
import { resumeSkillRegistry } from "./resume-skills.ts";
import { openSkillSet } from "./skills-home.ts";
import { openGuideSet } from "./guides-home.ts";
import { openMcpSetForProject, reportMcpWarnings, runWithMcpCleanup } from "./mcp-home.ts";
import { closeHooks, openEngineHooksForProject, reportHookWarnings, runWithHooksCleanup, sendCliOutcomeNotify, warnSkippedSettledJanitors } from "./hooks-home.ts";
import { openEngineLspForProject } from "./lsp-home.ts";
import { closeIndexServices } from "../index/services.ts";
import { closeLanguageServers } from "../index/lsp/manager.ts";
import { defaultRegistry, type ToolRegistry } from "../tools/registry.ts";

export type AuditToolSet = ToolRegistry | Readonly<Record<string, ToolDef>>;

function toolRecord(set: AuditToolSet): Readonly<Record<string, ToolDef>> {
  const maybe = set as Partial<ToolRegistry>;
  return maybe.tools instanceof Map && maybe.byName ? maybe.byName : (set as Readonly<Record<string, ToolDef>>);
}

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
  projectionsMatchRebuild: boolean;
  rewrites: Record<string, number>;
  compactions: { ok: number; failed: number };
  cache: CacheAuditReport;
  findings: string[];
}

export const TIER_ALLOWED_EFFECT_CLASSES: Readonly<Record<string, ReadonlySet<EffectClass>>> = Object.freeze({
  read: new Set<EffectClass>(["read"]),
  write: new Set<EffectClass>(["file_write", "git_commit"]),
  spawn: new Set<EffectClass>(["process_spawn", "spawn", "opaque"]),
  network: new Set<EffectClass>(["network_call", "external_service"]),
  gui: new Set<EffectClass>(["gui_action"]),
  opaque: new Set<EffectClass>(["opaque"]),
  config: new Set<EffectClass>(["self_config"]),
  persistent: new Set<EffectClass>(["persistent_effect"]),
});

export interface TierMatrixAuditResult {
  ok: boolean;
  checkedTools: string[];
  findings: string[];
}

export function auditToolsTierMatrix(
  toolSet: AuditToolSet,
  probeOpts?: { projectRoot?: string; stateDir?: string },
): TierMatrixAuditResult {
  const registry = toolRecord(toolSet);
  const findings: string[] = [];
  const checkedTools: string[] = [];

  for (const [toolName, def] of Object.entries(registry)) {
    checkedTools.push(toolName);
    const allowedSet = TIER_ALLOWED_EFFECT_CLASSES[def.tier];
    const eff = effectClassOf(def);
    if (!allowedSet || !allowedSet.has(eff)) {
      findings.push(`registered tool '${toolName}' has invalid tier=${def.tier} -> effectClass=${eff} mapping`);
    }
    if (def.classifyRange) {
      for (const cls of def.classifyRange) {
        if (!allowedSet || (!allowedSet.has(cls) && (def.tier === "read" || EFFECT_CLASS_RANK[cls] <= EFFECT_CLASS_RANK[eff]))) {
          findings.push(`registered tool '${toolName}' classify may return ${cls}, not allowed for tier=${def.tier}`);
        }
      }
    }
  }

  const builtIn = defaultRegistry();
  if (probeOpts?.projectRoot && registry === builtIn.byName) {
    const planReadVerdict = check("read_file", { path: "package.json" }, {
      mode: "plan",
      registry: builtIn,
      projectRoot: probeOpts.projectRoot,
      stateDir: probeOpts.stateDir,
    });
    if (planReadVerdict.verdict === "deny" && !planReadVerdict.reason.includes("not found")) {
      findings.push(`read_file unexpectedly denied in plan mode: ${planReadVerdict.reason}`);
    }
    const planWriteVerdict = check("write_file", { path: "probe.txt", content: "x" }, {
      mode: "plan",
      registry: builtIn,
      projectRoot: probeOpts.projectRoot,
      stateDir: probeOpts.stateDir,
    });
    if (planWriteVerdict.verdict !== "deny") {
      findings.push(`write_file must be denied in plan mode, got '${planWriteVerdict.verdict}'`);
    }
    const selfCfgVerdict = check(
      "write_file",
      { path: ".git/hooks/pre-commit", content: "#!/bin/sh\n" },
      {
        mode: "build",
        registry: builtIn,
        projectRoot: probeOpts.projectRoot,
        stateDir: probeOpts.stateDir,
        planEnvelope: { allowedTools: ["write_file"], maxEffectClass: "file_write", allowOutsideRoot: false },
      },
    );
    if (selfCfgVerdict.verdict !== "ask" || selfCfgVerdict.effectiveEffectClass !== "self_config") {
      findings.push(
        `write_file on .git/hooks must elevate to self_config+ask, got ${selfCfgVerdict.verdict}/${selfCfgVerdict.effectiveEffectClass}`,
      );
    }
  }

  return { ok: findings.length === 0, checkedTools, findings };
}

export function auditRun(
  db: Database,
  runId: string,
  stateDir: string | undefined,
  toolSet: AuditToolSet,
): AuditReport {
  const registry = toolRecord(toolSet);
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

  const matrixCheck = auditToolsTierMatrix(registry);
  let tierAnnotationsValid = matrixCheck.ok;
  findings.push(...matrixCheck.findings);

  let unconfirmedEffectsCount = 0;
  let secretSuspectCount = 0;
  let unredactedSecretsFound = 0;
  const rewriteCounts: Record<string, number> = {};
  let compactionsOk = 0;
  let compactionsFailed = 0;

  for (const e of events) {
    if (e.kind === "unconfirmed_effect") {
      unconfirmedEffectsCount++;
      findings.push(`unconfirmed_effect at seq=${e.seq}`);
    }
    if (e.kind === "transcript.rewrite") {
      let kind: unknown;
      try {
        kind = (JSON.parse(e.payload) as { kind?: unknown }).kind;
      } catch {
        kind = undefined;
      }
      if (typeof kind === "string" && (REWRITE_KINDS as readonly string[]).includes(kind)) {
        rewriteCounts[kind] = (rewriteCounts[kind] ?? 0) + 1;
      } else {
        rewriteCounts["unknown"] = (rewriteCounts["unknown"] ?? 0) + 1;
        findings.push(`transcript.rewrite at seq=${e.seq} has unknown kind`);
      }
    }
    if (e.kind === "governor.compacted") compactionsOk++;
    if (e.kind === "governor.compaction_failed") compactionsFailed++;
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
        const p = JSON.parse(e.payload) as {
          tool?: string;
          tier?: string;
          effectClass?: EffectClass;
          promotedFromEffectClass?: EffectClass;
          humanApprovalId?: string | null;
        };
        if (typeof p.tool === "string" && Object.prototype.hasOwnProperty.call(registry, p.tool)) {
          const def = registry[p.tool];
          if (p.tier && p.tier !== def.tier) {
            tierAnnotationsValid = false;
            findings.push(`tool.approved at seq=${e.seq} has mismatched tier ${p.tier} vs registry ${def.tier}`);
          }
          if (p.tier && p.effectClass) {
            const allowedSet = TIER_ALLOWED_EFFECT_CLASSES[p.tier];
            const isLegitPromotedSelfConfig =
              p.tier === "write" &&
              p.effectClass === "self_config" &&
              p.promotedFromEffectClass === "file_write" &&
              allowedSet?.has(p.promotedFromEffectClass) &&
              typeof p.humanApprovalId === "string" &&
              p.humanApprovalId.length > 0;
            if ((!allowedSet || !allowedSet.has(p.effectClass)) && !isLegitPromotedSelfConfig) {
              tierAnnotationsValid = false;
              findings.push(`tool.approved at seq=${e.seq} has incompatible tier=${p.tier} and effectClass=${p.effectClass}`);
            }
          }
        }
      } catch {}
    }
  }

  const normalizedTier =
    runRow.tier === "direct" || runRow.tier === "plan" || runRow.tier === "auto" ? runRow.tier : undefined;
  const integrity = verifyCompletionIntegrity(db, runId, stateDir, { tier: normalizedTier });
  const completionIntegrityOk = runRow.status === "succeeded" || runRow.status === "done_unverified" ? integrity.ok : true;
  if (!completionIntegrityOk && !integrity.ok) {
    findings.push(integrity.reason);
  }

  const projections = verifyProjections(db, runId);
  findings.push(...projections.diffs);

  const cacheAudit = auditCache(events);
  findings.push(...cacheAudit.findings);

  const rewrites: Record<string, number> = {};
  for (const k of REWRITE_KINDS) {
    if (rewriteCounts[k] !== undefined) rewrites[k] = rewriteCounts[k]!;
  }
  if (rewriteCounts["unknown"] !== undefined) rewrites["unknown"] = rewriteCounts["unknown"]!;

  return {
    runId,
    ok:
      statusMatchesRebuild &&
      countersMatchRebuild &&
      tierAnnotationsValid &&
      unredactedSecretsFound === 0 &&
      completionIntegrityOk &&
      projections.ok,
    statusMatchesRebuild,
    countersMatchRebuild,
    tierAnnotationsValid,
    unconfirmedEffectsCount,
    secretSuspectCount,
    unredactedSecretsFound,
    completionIntegrityOk,
    projectionsMatchRebuild: projections.ok,
    rewrites,
    compactions: { ok: compactionsOk, failed: compactionsFailed },
    cache: cacheAudit.cache,
    findings,
  };
}

export async function runCli(argv: string[]): Promise<{ exitCode: number; output: unknown }> {
  const catalog = defaultCatalog();
  const args = [...argv];
  const getFlag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
    return undefined;
  };
  const getFlags = (name: string): string[] => {
    const out: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === name) {
        if (i + 1 >= args.length) throw new Error(`missing value for ${name}`);
        out.push(args[i + 1]!);
        i++;
      } else if (a.startsWith(`${name}=`)) {
        out.push(a.slice(name.length + 1));
      }
    }
    return out;
  };
  const hasFlag = (name: string): boolean => args.includes(name);

  const stateDir = requireSingleFlag(args, "--state-dir") ?? defaultStateDir();
  if (args[0] === "mcp") {
    const projectRoot = resolve(requireSingleFlag(args, "--project-root") ?? process.cwd());
    return runMcpCommand(args.slice(1), { stateDir, projectRoot });
  }
  if (args[0] === "connect") return runConnectCommand(args.slice(1), { stateDir });
  if (args[0] === "disconnect") return runDisconnectCommand(args.slice(1), { stateDir });
  if (args[0] === "mcp-serve") return runMcpServeCommand(args.slice(1), { stateDir });
  // Audit, replay, doctor, and update must not create or migrate anything on their own.
  const readOnlyCmd =
    ["audit", "replay", "doctor", "update"].includes(args[0] ?? "") ||
    (args[0] === "store" && args[1] === "verify" && !args.includes("--repair"));
  if (!readOnlyCmd) mkdirSync(stateDir, { recursive: true });
  const dbPath = getFlag("--db") ?? join(stateDir, "harness.db");
  const projectRoot = resolve(requireSingleFlag(args, "--project-root") ?? process.cwd());
  const harnessRoot = getFlag("--harness-root") ? resolve(getFlag("--harness-root")!) : undefined;
  const allowedRootsRaw = getFlag("--allowed-roots");
  const outsideRootPolicy: OutsideRootPolicy | undefined = allowedRootsRaw
    ? {
        allowedRoots: allowedRootsRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => resolve(s)),
        allowReads: !hasFlag("--no-outside-reads"),
      }
    : undefined;
  const parseOptNum = (flag: string): number | undefined => {
    const raw = getFlag(flag);
    if (raw === undefined) return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(`invalid numeric flag ${flag}=${raw}`);
    return n;
  };
  const cmd = args[0];

  if (cmd === "exec") {
    recoverRestoreJournalsForPath(dbPath, stateDir);
    const exitCode = await runExec(args.slice(1), {
      stdout: (s) => process.stdout.write(s),
      stderr: (s) => process.stderr.write(s),
    });
    return { exitCode, output: undefined };
  }

  if (cmd === "tui") {
    const exitCode = await runTuiCommand(args.slice(1));
    return { exitCode, output: undefined };
  }

  if (cmd === "update") {
    return await runUpdateCommand(args.slice(1), { stateDir });
  }

  let snapshotDir: string | null = null;
  let db: ReturnType<typeof openLog>;
  if (readOnlyCmd) {
    if (!existsSync(dbPath)) throw new Error(`database not found: ${dbPath}`);
    // verifyProjections writes inside a rolled-back savepoint, so it runs on a consistent copy.
    snapshotDir = mkdtempSync(join(tmpdir(), "lma-audit-"));
    const copy = join(snapshotDir, "snapshot.db");
    try {
      const src = openDatabase(dbPath, { readonly: true });
      try {
        src.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
      } finally {
        src.close();
      }
      db = openLog(copy);
    } catch (e) {
      rmSync(snapshotDir, { recursive: true, force: true });
      throw e;
    }
  } else {
    db = openLog(dbPath);
  }
  try {
    if (!readOnlyCmd) {
      try {
        recoverRestoreJournals(db, stateDir);
      } catch (e) {
        console.error(`restore recovery failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (cmd === "replay") {
      const runId = args[1];
      if (!runId) throw new Error("usage: cli.ts replay <runId> [--db path]");
      const report = replayRun(db, runId);
      return { exitCode: 0, output: report };
    }

    if (cmd === "audit") {
      const runId = args[1];
      if (!runId) throw new Error("usage: cli.ts audit <runId> [--db path]");
      const reg = loadProjectRegistry(catalog, stateDir, projectRoot);
      if (!reg.ok) return { exitCode: reg.exitCode, output: reg.output };
      const report = auditRun(db, runId, stateDir, reg.registry);
      return { exitCode: report.ok ? 0 : 1, output: report };
    }

    if (cmd === "doctor") {
      if (isEnvDoctorCommand(args.slice(1))) {
        return await runDoctorEnvCommand(args.slice(1), { db, projectRoot, stateDir });
      }
      return runDoctorCommand(args.slice(1), { db, projectRoot });
    }

    if (cmd === "store") {
      return runStoreCommand(args.slice(1), { db, stateDir, projectRoot });
    }

    if (cmd === "session" && (args[1] === "export" || args[1] === "import")) {
      return runSessionCommand(args.slice(1), { db, stateDir });
    }

    if (cmd === "checkpoint" && args[1] === "bisect") {
      return await runBisect(args.slice(2), { db, registry: catalog.base, stateDir, projectRoot });
    }

    if (cmd === "checkpoint" && args[1] === "land") {
      return await runLand(args.slice(2), { db, registry: catalog.base, stateDir, projectRoot });
    }

    if (cmd === "checkpoint" && isCheckpointSubcommand(args[1])) {
      return runCheckpointCommand(args.slice(1), { db, stateDir, projectRoot, ...(harnessRoot ? { harnessRoot } : {}) });
    }

    if (cmd === "checkpoint") {
      const runId = args[1];
      if (!runId) throw new Error("usage: cli.ts checkpoint <runId> [--label name] [--db path] [--state-dir dir]");
      const label = getFlag("--label");
      const reg = loadProjectRegistry(catalog, stateDir, projectRoot);
      if (!reg.ok) return { exitCode: reg.exitCode, output: reg.output };
      const ckpt = createCheckpoint(db, runId, {
        label,
        registry: reg.registry,
        projectRoot,
        allowedRoots: outsideRootPolicy?.allowedRoots,
        stateDir,
        harnessRoot,
      });
      return { exitCode: 0, output: ckpt };
    }

    if (cmd === "rollback") {
      const runId = args[1];
      const ckptIdStr = args[2];
      if (!runId || !ckptIdStr) {
        throw new Error(
          "usage: cli.ts rollback <runId> <ckptId> [--db path] [--state-dir dir] [--project-root dir] [--force] [--approval-id id]",
        );
      }
      const reg = loadProjectRegistry(catalog, stateDir, projectRoot);
      if (!reg.ok) return { exitCode: reg.exitCode, output: reg.output };
      const res = await rollbackToCheckpoint(db, runId, Number(ckptIdStr), {
        registry: reg.registry,
        projectRoot,
        allowedRoots: outsideRootPolicy?.allowedRoots,
        stateDir,
        harnessRoot,
        force: hasFlag("--force"),
        humanApprovalId: getFlag("--approval-id"),
      });
      return { exitCode: res.ok ? 0 : 1, output: res };
    }

    if (cmd === "set-always-allow") {
      const runId = args[1];
      const valStr = args[2];
      if (!runId || (valStr !== "true" && valStr !== "false")) {
        throw new Error("usage: cli.ts set-always-allow <runId> <true|false> [--db path] [--scope scope]");
      }
      const ev = setAlwaysAllow(db, runId, valStr === "true", "user", getFlag("--scope") ?? "outside_root");
      return { exitCode: 0, output: ev };
    }

    if (cmd === "run" && args[1] === "diff") {
      return runRunDiff(args.slice(2), { db, stateDir, projectRoot });
    }

    if (cmd === "run") {
      markInside(stateDir);
      const manifestPath = args[1];
      if (!manifestPath) {
        throw new Error(
          "usage: cli.ts run <manifest.json> [--run-id id] [--mode build|plan] [--provider <spec>] [--approve-plan] [--attach <path>]",
        );
      }
      const manifest = JSON.parse(readFileSync(resolve(manifestPath), "utf8")) as GraphManifestSpec;
      const runId = getFlag("--run-id") ?? `run-${Date.now()}`;
      const setup = resolveGraphRunSetup({
        catalog,
        mode: (getFlag("--mode") as "plan" | "build") ?? "build",
        projectRoot,
        stateDir,
        ...(harnessRoot !== undefined ? { harnessRoot } : {}),
        ...(outsideRootPolicy ? { outsideRootPolicy } : {}),
        flagProviders: getFlags("--provider"),
        alwaysAllow: hasFlag("--allow-all") || hasFlag("--always-allow"),
        approvePlan: hasFlag("--approve-plan"),
        maxSteps: parseOptNum("--max-steps"),
        maxTokens: parseOptNum("--max-tokens"),
        maxCostUsd: parseOptNum("--max-cost-usd"),
        notifyOnly: hasFlag("--notify-only"),
        attachPaths: getFlags("--attach"),
      });
      if (!setup.ok) return { exitCode: setup.exitCode, output: setup.output };
      if (setup.policyIgnored) console.error(sanitizeCliText(`policy .koichi/policy.json ignored: ${setup.policyIgnored}; run 'policy approve' to use it`));
      let out;
      try {
        out = await runWithHooksCleanup(setup.execOpts.hooks, async (hookSignal) => {
          const outcome = await runWithMcpCleanup(setup.execOpts.mcp, (mcpSignal) => {
            const signal = hookSignal && mcpSignal ? AbortSignal.any([hookSignal, mcpSignal]) : (hookSignal ?? mcpSignal);
            return runGraph(db, runId, manifest, signal ? { ...setup.execOpts, signal } : setup.execOpts);
          });
          const onWarning = (w: string): void => console.error(sanitizeCliText(w));
          if (!hookSignal?.aborted) {
            if (outcome.status === "succeeded") warnSkippedSettledJanitors(setup.execOpts.hooks, onWarning);
            await sendCliOutcomeNotify(setup.execOpts.hooks, {
              runId,
              projectRoot,
              status: outcome.status,
              pauseReason: outcome.pauseReason,
              onWarning,
              ...(hookSignal ? { signal: hookSignal } : {}),
            });
          }
          return outcome;
        }, { lsp: setup.execOpts.lsp });
      } finally {
        reportMcpWarnings(setup.execOpts.mcp, (w) => console.error(sanitizeCliText(w)));
        reportHookWarnings(setup.execOpts.hooks, (w) => console.error(sanitizeCliText(w)));
        await setup.execOpts.guides?.close();
        await closeHooks(setup.execOpts.hooks);
      }
      return { exitCode: out.status === "failed" || out.maintenanceReadOnly ? 1 : 0, output: out };
    }

    if (cmd === "resume") {
      markInside(stateDir);
      const runId = args[1];
      if (!runId) throw new Error("usage: cli.ts resume <runId> [flags]");
      const approvePlan = hasFlag("--approve-plan");
      const approveAmendment = hasFlag("--approve-amendment");
      const ackDrift = hasFlag("--ack-drift");
      const ackRegistryChange = hasFlag("--ack-registry-change");
      const rejectUnverified = hasFlag("--reject-unverified");
      const notifyOnly = hasFlag("--notify-only");
      const grantSteps = parseOptNum("--grant-steps");
      const grantTokens = parseOptNum("--grant-tokens");
      const grantCostUsd = parseOptNum("--grant-cost-usd");
      const answer = getFlag("--answer");
      const humanApprovalId =
        getFlag("--approval-id") ?? (hasFlag("--approve-ask") ? `cli-approval-${Date.now()}` : undefined);
      const grantScopeRaw = getFlag("--grant-scope");
      if (grantScopeRaw !== undefined && grantScopeRaw !== "run") {
        throw new Error("usage: cli.ts resume <runId> [--grant-scope run]");
      }

      const live = resolveCliLiveOptions(catalog, getFlags("--provider"), stateDir, projectRoot);
      if (!live.ok) return { exitCode: live.exitCode, output: live.output };
      const { op, primaryId, modelOpts, quota } = live;
      warnIfProviderSwitched(db, runId, primaryId);
      const resumeTools = resumeCodeGraphOpts(catalog, db, stateDir, runId, effectiveCodeGraph(op.codeGraph, op.codeMode));
      const baseResumeReg = resumeTools.registry ?? catalog.base;
      const resumeSkills = openSkillSet({ stateDir, projectRoot, attended: false, toolNames: new Set(baseResumeReg.tools.keys()) });
      const resumeGuides =
        op.guides && Object.keys(op.guides).length > 0
          ? openGuideSet({ stateDir, guides: op.guides, definedIn: op.userConfigPath ?? "" })
          : undefined;
      const resumeGuideReg = catalog.withGuide(
        resumeSkillRegistry(catalog, db, stateDir, runId, baseResumeReg, resumeSkills),
        Boolean(resumeGuides?.hasGuideTool()),
      );
      if (resumeGuideReg !== baseResumeReg) resumeSkills.setToolNames(new Set(resumeGuideReg.tools.keys()));
      const resumeMcp = openMcpSetForProject({
        stateDir,
        projectRoot,
        onWarning: (w) => console.error(sanitizeCliText(w)),
      });
      const resumeReg = catalog.withMcp(resumeGuideReg, resumeMcp);
      const warnResumeMcp = (w: string): void => console.error(sanitizeCliText(w));
      reportMcpWarnings(resumeMcp, warnResumeMcp);
      const resumeHooks = openEngineHooksForProject({
        stateDir,
        projectRoot,
        onWarning: warnResumeMcp,
      });
      const resumeLsp = openEngineLspForProject({
        stateDir,
        projectRoot,
        codeGraph: effectiveCodeGraph(op.codeGraph, op.codeMode),
        onWarning: warnResumeMcp,
      });
      const policy = loadProjectPolicy(stateDir, projectRoot, resumeGuideReg.version);
      if (policy.status === "ignored") console.error(sanitizeCliText(`policy .koichi/policy.json ignored: ${policy.reason}; run 'policy approve' to use it`));
      let res;
      try {
        res = await runWithHooksCleanup(resumeHooks, async (hookSignal) => {
          const outcome = await runWithMcpCleanup(resumeMcp, (mcpSignal) => {
            const signal = hookSignal && mcpSignal ? AbortSignal.any([hookSignal, mcpSignal]) : (hookSignal ?? mcpSignal);
            return resumeGraph(db, runId, {
              mode: (getFlag("--mode") as "plan" | "build") ?? "build",
              projectRoot,
              outsideRootPolicy,
              alwaysAllow: hasFlag("--allow-all") || hasFlag("--always-allow"),
              stateDir,
              harnessRoot,
              skills: resumeSkills,
              ...(resumeGuides ? { guides: resumeGuides } : {}),
              ...(resumeMcp ? { mcp: resumeMcp } : {}),
              ...(resumeHooks ? { hooks: resumeHooks } : {}),
              ...(resumeLsp ? { lsp: resumeLsp } : {}),
              ...(signal ? { signal } : {}),
              attended: false,
              approvePlan,
              approveAmendment,
              ackDrift,
              ackRegistryChange,
              rejectUnverified,
              ...(notifyOnly ? { notifyOnly: true } : {}),
              answer,
              humanApprovalId,
              denyAsk: hasFlag("--deny-ask"),
              ...(policy.status === "approved" ? { projectGrants: { sha256: policy.sha256, grants: policy.grants } } : {}),
              ...(grantScopeRaw === "run" ? { grantScope: "run" as const } : {}),
              ...modelOpts,
              ...(quota ? { quota } : {}),
              ...(op.operatorInstructions ? { operatorInstructions: op.operatorInstructions } : {}),
              ...(op.toolsOutputBudget !== undefined ? { toolsOutputBudget: op.toolsOutputBudget } : {}),
              ...(op.approvalsAllow ? { approvalsAllow: op.approvalsAllow } : {}),
              ...(op.skills ? { skillChecks: op.skills } : {}),
              ...resumeTools,
              registry: resumeReg,
              permissions: effectivePermissions(op, policy.status === "approved" ? policy.permissions : undefined),
              budgetGrant: {
                ...(grantSteps !== undefined ? { grantSteps } : {}),
                ...(grantTokens !== undefined ? { grantTokens } : {}),
                ...(grantCostUsd !== undefined ? { grantCostUsd } : {}),
                ...(notifyOnly ? { notifyOnly: true } : {}),
              },
            });
          });
          if (!hookSignal?.aborted) {
            if (outcome.status === "succeeded") warnSkippedSettledJanitors(resumeHooks, warnResumeMcp);
            await sendCliOutcomeNotify(resumeHooks, {
              runId,
              projectRoot,
              status: outcome.status,
              pauseReason: outcome.pauseReason,
              onWarning: warnResumeMcp,
              ...(hookSignal ? { signal: hookSignal } : {}),
            });
          }
          return outcome;
        }, { lsp: resumeLsp });
      } finally {
        reportMcpWarnings(resumeMcp, warnResumeMcp);
        reportHookWarnings(resumeHooks, warnResumeMcp);
        await resumeGuides?.close();
        await closeHooks(resumeHooks);
      }
      return { exitCode: res.status === "failed" || res.maintenanceReadOnly ? 1 : 0, output: res };
    }

    if (cmd === "trust") {
      return { exitCode: 0, output: trustCliProject(stateDir, projectRoot) };
    }

    if (cmd === "policy") {
      const reg = loadProjectRegistry(catalog, stateDir, projectRoot);
      if (!reg.ok) return { exitCode: reg.exitCode, output: reg.output };
      return runPolicyCommand(args.slice(1), { stateDir, projectRoot, registryVersion: reg.registry.version });
    }

    if (cmd === "procs") {
      return await runProcsCommand(args.slice(1), { stateDir, db });
    }

    if (cmd === "quota") {
      return runQuotaCommand({ stateDir, projectRoot, knownTools: catalog.knownTools, all: hasFlag("--all") });
    }

    if (cmd === "outside") {
      return runOutsideCommand(args.slice(1), { stateDir, projectRoot });
    }

    if (cmd === "skills" && args[1] === "test") {
      return await runSkillsTestCommand(args.slice(2), { stateDir, projectRoot });
    }

    if (cmd === "skills") {
      return runSkillsCommand(args.slice(1), { stateDir, projectRoot });
    }

    if (cmd === "clients") {
      return runClientsCommand(args.slice(1), { stateDir });
    }

    if (cmd === "index") {
      const sub = args[1];
      if (sub === "remove") return { exitCode: 0, output: { removed: await removeProjectIndex(stateDir, projectRoot), projectRoot } };
      if (sub === "prune") return { exitCode: 0, output: { removed: await pruneIndexes(stateDir) } };
      throw new Error("usage: cli.ts index <remove [--project-root dir]|prune>");
    }

    if (cmd === "pricing") {
      const sub = args[1];
      if (sub === "refresh") {
        return await runPricingRefreshCommand({ stateDir, projectRoot, knownTools: catalog.knownTools });
      }
      if (sub === "show") {
        return runPricingShowCommand(args[2] ?? "", { stateDir, projectRoot, knownTools: catalog.knownTools });
      }
      throw new Error("usage: cli.ts pricing <refresh|show <provider>/<model>>");
    }

    if (cmd === "calibrate") {
      const valueFlags = new Set([
        "--state-dir",
        "--db",
        "--project-root",
        "--harness-root",
        "--allowed-roots",
        "--model",
        "--context-tokens",
      ]);
      let provider: string | undefined;
      for (let i = 1; i < args.length; i++) {
        const arg = args[i]!;
        if (valueFlags.has(arg)) {
          i++;
          continue;
        }
        if (arg.startsWith("-")) continue;
        provider = arg;
        break;
      }
      const contextTokens = parseOptNum("--context-tokens");
      return await runCalibrateCommand({
        stateDir,
        projectRoot,
        knownTools: catalog.knownTools,
        provider,
        model: getFlag("--model"),
        ...(contextTokens !== undefined ? { contextTokens } : {}),
      });
    }

    if (cmd === "slice") {
      markInside(stateDir);
      const runId = getFlag("--run-id") ?? `slice-${Date.now()}`;
      const tool = getFlag("--tool") ?? "read_file";
      const toolArgsRaw = getFlag("--args") ?? '{"path":"package.json"}';
      const parsedArgs = JSON.parse(toolArgsRaw) as Record<string, unknown>;
      const mode = (getFlag("--mode") as "plan" | "build") ?? "build";
      const manifest = buildDirectGraph({
        id: `direct-${runId}`,
        tool,
        args: parsedArgs,
      });
      const warnSlice = (w: string): void => console.error(sanitizeCliText(w));
      const sliceHooks = openEngineHooksForProject({
        stateDir,
        projectRoot,
        onWarning: warnSlice,
      });
      const sliceLsp = openEngineLspForProject({
        stateDir,
        projectRoot,
        onWarning: warnSlice,
      });
      let out;
      try {
        out = await runWithHooksCleanup(sliceHooks, (signal) =>
          runGraph(db, runId, manifest, {
            mode,
            projectRoot,
            outsideRootPolicy,
            alwaysAllow: hasFlag("--allow-all") || hasFlag("--always-allow"),
            stateDir,
            harnessRoot,
            ...(sliceHooks ? { hooks: sliceHooks } : {}),
            ...(sliceLsp ? { lsp: sliceLsp } : {}),
            ...(signal ? { signal } : {}),
          }),
          { lsp: sliceLsp },
        );
        if (out.status === "succeeded") warnSkippedSettledJanitors(sliceHooks, warnSlice);
      } finally {
        reportHookWarnings(sliceHooks, warnSlice);
        await closeHooks(sliceHooks);
      }
      return { exitCode: out.status === "succeeded" ? 0 : 1, output: out };
    }

    if (cmd === "serve") {
      markInside(stateDir);
      return await runServeCommand({
        catalog,
        db,
        stateDir,
        stdio: hasFlag("--stdio"),
        idleExitMs: parseOptNum("--idle-exit-ms"),
      });
    }

    if (cmd === "grants") {
      const sub = args[1];
      const runId = args[2];
      if (sub === "list" && runId) {
        return { exitCode: 0, output: listGrants(db, runId).map((row) => JSON.stringify(row)).join("\n") };
      }
      if (sub === "revoke" && runId && args[3] !== undefined) {
        const grantEventId = Number(args[3]);
        if (!Number.isInteger(grantEventId)) throw new Error("usage: cli.ts grants revoke <runId> <grantEventId>");
        return { exitCode: 0, output: revokeGrant(db, runId, grantEventId, "user") };
      }
      throw new Error("usage: cli.ts grants <list <runId>|revoke <runId> <grantEventId>>");
    }

    throw new Error(
      `unknown cli command '${String(cmd)}': expected exec | tui | update | run | replay | audit | doctor | checkpoint | rollback | resume | set-always-allow | trust | quota | pricing | index | procs | calibrate | slice | serve | grants | connect | disconnect | mcp-serve`,
    );
  } finally {
    await closeIndexServices().catch(() => undefined);
    await closeLanguageServers().catch(() => undefined);
    db.close();
    if (snapshotDir) rmSync(snapshotDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  withServeLog(argv, () => runCli(argv))
    .then(({ exitCode, output }) => {
      if (output !== undefined) console.log(typeof output === "string" ? sanitizeCliText(output) : JSON.stringify(output, null, 2));
      process.exit(exitCode);
    })
    .catch((e) => {
      console.error(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
      process.exit(1);
    });
}
