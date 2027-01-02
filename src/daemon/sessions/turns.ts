import { appendEvent, readRun } from "../../core/event-log.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import { loadProjectPolicy } from "../../gateway/policy.ts";
import { effectivePermissions } from "../../gateway/permissions/effective.ts";
import { argHash } from "../../gateway/grants.ts";
import { runGraph, type GraphRunOutcome } from "../../graph/executor.ts";
import type { GraphExecutorOptions, PromptOrigin, PromptPart } from "../../graph/engine/types.ts";
import { parseOutsideItemRef, type OutsideItemRef } from "../../graph/engine/outside-open-ask.ts";
import { buildReActGraph } from "../../graph/nodes.ts";
import type { Provider } from "../../providers/types.ts";
import { resolveCliLiveOptions } from "../../runtime/cli-live.ts";
import { openSkillSet } from "../../runtime/skills-home.ts";
import { loadUserGuides, openGuideSet } from "../../runtime/guides-home.ts";
import { createSessionMcp, loadMcpConfigForProject, reportMcpWarnings } from "../../runtime/mcp-home.ts";
import { openEngineHooksForProject } from "../../runtime/hooks-home.ts";
import { openEngineLspForProject } from "../../runtime/lsp-home.ts";
import { abortSessionSettleJanitor, hookWarningSetFor, notifyQuestion, notifyTurnDone, settleAndNotifyTurnDone } from "./hook-turns.ts";
import { sanitizeCliText } from "../../runtime/cli-sanitize.ts";
import type { GuidesConfig } from "../../config/guides.ts";
import type { OutsideApprovals } from "../../outside/approvals.ts";
import type { OutsideLauncher } from "../../outside/launch.ts";
import type { ToolCatalog } from "../../tools/catalog.ts";
import type { ToolRegistry } from "../../tools/registry.ts";
import type { EffectClass } from "../../tools/contracts.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import type { OutsideItemSource } from "../outside-methods.ts";
import type { Fanout } from "../fanout.ts";
import { jsonRpcError } from "../dispatch.ts";
import { pauseAskId } from "../ask-id.ts";
import { applySessionAllow } from "./approvals.ts";
import { isEffectClass, reachesOutsideRoot } from "./provenance.ts";
import { sessionToolOpts } from "./graph-switch.ts";
import { smartOpts } from "./held.ts";
import { heldNote } from "./held-note.ts";
import { drainHeld } from "./held-run.ts";
import { endPausedRun, pausedForGood, releasePausedRun } from "./paused-turn.ts";
import { ensureScratchDir } from "./scratch.ts";
import { carriedEnvelope } from "./session-grants.ts";
import { rewindMemory } from "../../core/rewind-memory.ts";
import { runWasSetUp } from "./run-setup.ts";
import { SessionStore, type ActiveTurn, type PendingAsk, type SessionRecord, type UnsentPrompt } from "./store.ts";

export interface SessionDeps {
  db: Database;
  sessions: SessionStore;
  fanout: Fanout;
  stateDir: string;
  catalog: ToolCatalog;
  outsideItems?: OutsideItemSource;
  providerFactory?: () => Provider;
  outsideApprovals?: OutsideApprovals;
  outsideLauncher?: OutsideLauncher;
}

export function execMode(session: SessionRecord): "plan" | "build" {
  return session.mode === "plan" ? "plan" : "build";
}

export function isSmartMode(session: SessionRecord): boolean {
  return session.mode === "smart";
}

export function requireSession(deps: SessionDeps, sessionId: string): SessionRecord {
  const session = deps.sessions.get(sessionId);
  if (!session) throw jsonRpcError(ERROR_CODES.not_found, `unknown session: ${sessionId}`);
  return session;
}

export function assertNotBusy(session: SessionRecord): void {
  if (session.busy) throw jsonRpcError(ERROR_CODES.invalid_state, `session ${session.sessionId} is restoring files`);
}

export function sessionRegistry(deps: Pick<SessionDeps, "catalog">, session: SessionRecord | null | undefined): ToolRegistry {
  return session?.registry ?? deps.catalog.base;
}

export function turnExecBase(deps: SessionDeps, session: SessionRecord, refreshOpts?: { keepNotices?: boolean; newTurn?: boolean }): GraphExecutorOptions {
  const base = turnExecOpts(deps, session, refreshOpts);
  session.registry = base.registry;
  return base;
}

export function ensureTurnExecBase(deps: SessionDeps, session: SessionRecord, turn: ActiveTurn): GraphExecutorOptions {
  if (!turn.needsExecBase) return turn.execBase;
  turn.execBase = turnExecBase(deps, session);
  turn.needsExecBase = false;
  return turn.execBase;
}

export function ensureSessionSkills(
  deps: SessionDeps,
  session: SessionRecord,
  baseRegistry: ToolRegistry,
  attended: boolean,
  refreshOpts?: { keepNotices?: boolean; newTurn?: boolean },
) {
  const toolNames = new Set(baseRegistry.tools.keys());
  if (!session.skills) {
    session.skills = openSkillSet({
      stateDir: deps.stateDir,
      projectRoot: session.projectRoot,
      attended,
      toolNames,
    });
  } else {
    session.skills.refresh(toolNames, refreshOpts);
  }
  const registry = deps.catalog.withSkill(baseRegistry, session.skills.hasSkillTool());
  if (registry !== baseRegistry) {
    session.skills.setToolNames(new Set(registry.tools.keys()));
  }
  return { skills: session.skills, registry };
}

function sessionGuides(
  deps: SessionDeps,
  registry: ToolRegistry,
  loaded: { guides: GuidesConfig; definedIn: string } | null,
) {
  if (!loaded || Object.keys(loaded.guides).length === 0) {
    return { registry };
  }
  const guides = openGuideSet({
    stateDir: deps.stateDir,
    guides: loaded.guides,
    definedIn: loaded.definedIn,
    ...(deps.outsideApprovals ? { approvals: deps.outsideApprovals } : {}),
    ...(deps.outsideLauncher ? { launcher: deps.outsideLauncher } : {}),
  });
  return {
    guides,
    registry: deps.catalog.withGuide(registry, guides.hasGuideTool()),
  };
}

function ensureSessionMcp(
  deps: SessionDeps,
  session: SessionRecord,
  guideReg: ToolRegistry,
) {
  const warnings: string[] = [];
  const config = loadMcpConfigForProject(deps.stateDir, session.projectRoot, { warnings });
  for (const w of warnings) console.warn(sanitizeCliText(w));
  for (const err of config.errors) console.error(sanitizeCliText(err));
  if (config.servers.length === 0) {
    session.mcp?.sync(config);
    return { registry: guideReg };
  }
  if (!session.mcp) {
    session.mcp = createSessionMcp({
      stateDir: deps.stateDir,
      projectRoot: session.projectRoot,
      config,
      ...(deps.outsideApprovals ? { approvals: deps.outsideApprovals } : {}),
    });
  } else {
    session.mcp.sync(config);
  }
  const registry = deps.catalog.withMcp(guideReg, session.mcp);
  reportMcpWarnings(session.mcp, (w) => console.warn(sanitizeCliText(w)));
  return { mcp: session.mcp, registry };
}

function sessionHooks(deps: SessionDeps, session: SessionRecord) {
  return openEngineHooksForProject({
    stateDir: deps.stateDir,
    projectRoot: session.projectRoot,
    ...(deps.outsideApprovals ? { approvals: deps.outsideApprovals } : {}),
    ...(deps.outsideLauncher ? { launcher: deps.outsideLauncher } : {}),
    seenWarnings: hookWarningSetFor(session),
    onWarning: (w) => console.warn(sanitizeCliText(w)),
  });
}

function sessionLsp(deps: SessionDeps, session: SessionRecord) {
  return openEngineLspForProject({
    stateDir: deps.stateDir,
    projectRoot: session.projectRoot,
    onWarning: (w) => console.warn(sanitizeCliText(w)),
  });
}

function turnExecOpts(deps: SessionDeps, session: SessionRecord, refreshOpts?: { keepNotices?: boolean; newTurn?: boolean }): GraphExecutorOptions & { registry: ToolRegistry } {
  const scratchDir = ensureScratchDir(session.sessionId);
  const outsideRootPolicy = { allowedRoots: [scratchDir], projectRoots: [scratchDir] };
  const attended = session.attended !== false;
  if (deps.providerFactory) {
    const { skills, registry: skillReg } = ensureSessionSkills(deps, session, deps.catalog.base, attended, refreshOpts);
    const { guides, registry: guideReg } = sessionGuides(deps, skillReg, loadUserGuides(deps.stateDir));
    const { mcp, registry } = ensureSessionMcp(deps, session, guideReg);
    const hooks = sessionHooks(deps, session);
    const lsp = sessionLsp(deps, session);
    const policy = loadProjectPolicy(deps.stateDir, session.projectRoot, guideReg.version);
    return {
      mode: execMode(session),
      ...smartOpts(session),
      envelopeDefersToTable: true,
      sessionId: session.sessionId,
      projectRoot: session.projectRoot,
      stateDir: deps.stateDir,
      provider: deps.providerFactory(),
      registry,
      skills,
      ...(guides ? { guides } : {}),
      ...(mcp ? { mcp } : {}),
      ...(hooks ? { hooks } : {}),
      ...(lsp ? { lsp } : {}),
      attended,
      outsideRootPolicy,
      scratchDir,
      permissions: effectivePermissions(undefined, policy.status === "approved" ? policy.permissions : undefined),
    };
  }
  const live = resolveCliLiveOptions(deps.catalog, session.model ? [session.model] : [], deps.stateDir, session.projectRoot, session.effort ? { effort: session.effort } : undefined);
  if (!live.ok) throw jsonRpcError(ERROR_CODES.invalid_params, live.output);
  const toolOpts = sessionToolOpts(deps, session.sessionId, live.op);
  const { skills, registry: skillReg } = ensureSessionSkills(deps, session, toolOpts.registry, attended, refreshOpts);
  const { guides, registry: guideReg } = sessionGuides(
    deps,
    skillReg,
    live.op.guides ? { guides: live.op.guides, definedIn: live.op.userConfigPath ?? "" } : null,
  );
  const { mcp, registry } = ensureSessionMcp(deps, session, guideReg);
  const hooks = sessionHooks(deps, session);
  const lsp = sessionLsp(deps, session);
  const policy = loadProjectPolicy(deps.stateDir, session.projectRoot, guideReg.version);
  const permissions = effectivePermissions(live.op, policy.status === "approved" ? policy.permissions : undefined);
  return {
    mode: execMode(session),
    ...smartOpts(session),
    envelopeDefersToTable: true,
    sessionId: session.sessionId,
    projectRoot: session.projectRoot,
    stateDir: deps.stateDir,
    outsideRootPolicy,
    scratchDir,
    permissions,
    skills,
    ...(guides ? { guides } : {}),
    ...(mcp ? { mcp } : {}),
    ...(hooks ? { hooks } : {}),
    ...(lsp ? { lsp } : {}),
    attended,
    ...live.modelOpts,
    ...(live.quota ? { quota: live.quota } : {}),
    ...(live.op.operatorInstructions ? { operatorInstructions: live.op.operatorInstructions } : {}),
    ...(live.op.toolsOutputBudget !== undefined ? { toolsOutputBudget: live.op.toolsOutputBudget } : {}),
    ...(live.op.approvalsAllow ? { approvalsAllow: live.op.approvalsAllow } : {}),
    ...(live.op.reviewer ? { reviewer: live.op.reviewer } : {}),
    ...(live.op.skills ? { skillChecks: live.op.skills } : {}),
    ...toolOpts,
    registry,
    ...(policy.status === "approved" ? { projectGrants: { sha256: policy.sha256, grants: policy.grants } } : {}),
  };
}

export function buildPrompt(
  session: SessionRecord,
  extra: string,
  extraOrigin: PromptOrigin = "human",
  extraProgram?: string,
): { text: string; parts: PromptPart[] } {
  const notes = session.btwNotes.map((n) => ({ ...n, text: `<btw>\n${n.text}\n</btw>` }));
  const steers = session.steerQueue;
  const chunks = notes.map((n) => n.text);
  if (steers.length > 0) chunks.push(steers.map((s) => s.text).join("\n"));
  if (extra.length > 0) chunks.push(extra);
  const parts = [
    ...notes,
    ...steers,
    ...(extra.length > 0 ? [{ text: extra, origin: extraOrigin, ...(extraProgram !== undefined ? { program: extraProgram } : {}) }] : []),
  ];
  return { text: chunks.join("\n\n"), parts };
}

export function readProposalArgs(db: Database, proposalEventId: number): { tool: string; args: unknown } | null {
  try {
    const row = db
      .query("SELECT kind, payload FROM events WHERE id = ?")
      .get(proposalEventId) as { kind: string; payload: string } | null;
    if (!row || row.kind !== "tool.proposed") return null;
    const rec = JSON.parse(row.payload) as Record<string, unknown>;
    if (typeof rec["tool"] !== "string") return null;
    return { tool: rec["tool"], args: "args" in rec ? rec["args"] : {} };
  } catch {
    return null;
  }
}

export function extractPendingAsk(db: Database, runId: string): PendingAsk | null {
  let paused: { parent_id: number | null; payload: string; eventId: number; repeated: boolean } | null = null;
  const seenProposals = new Set<number>();
  try {
    for (const e of readRun(db, runId)) {
      if (e.kind !== "run.paused") continue;
      let isAskPause = false;
      try {
        const reason = (JSON.parse(e.payload) as { reason?: unknown }).reason;
        isAskPause = reason === "awaiting-ask" || reason === "awaiting-amendment";
      } catch {}
      const repeated = isAskPause && e.parent_id !== null && seenProposals.has(e.parent_id);
      if (isAskPause && e.parent_id !== null) seenProposals.add(e.parent_id);
      paused = { parent_id: e.parent_id, payload: e.payload, eventId: e.id, repeated };
    }
  } catch {
    return null;
  }
  if (!paused) return null;
  let reason = "";
  let tool: string | null = null;
  let askScope: string | null = null;
  let irreversible = false;
  let outsideRoot: boolean | null = null;
  let unverified: number[] = [];
  let outsideItem: OutsideItemRef | undefined;
  let mcpDefHash: string | undefined;
  let effectiveEffectClass: EffectClass | undefined;
  try {
    const rec = JSON.parse(paused.payload) as Record<string, unknown>;
    if (typeof rec["reason"] === "string") reason = rec["reason"];
    if (typeof rec["tool"] === "string") tool = rec["tool"];
    if (typeof rec["askScope"] === "string") askScope = rec["askScope"];
    irreversible = rec["irreversible"] === true;
    if (typeof rec["inProjectRoot"] === "boolean" || rec["outsideWrite"] === true) outsideRoot = reachesOutsideRoot(rec);
    outsideItem = parseOutsideItemRef(rec["outsideItem"]);
    if (typeof rec["mcpDefHash"] === "string" && rec["mcpDefHash"].length > 0) mcpDefHash = rec["mcpDefHash"];
    if (isEffectClass(rec["effectiveEffectClass"])) effectiveEffectClass = rec["effectiveEffectClass"];
    else if (isEffectClass(rec["effectClass"])) effectiveEffectClass = rec["effectClass"];
    const ids = rec["unverifiedEventIds"] ?? rec["pendingUnverifiedEventIds"];
    if (Array.isArray(ids)) unverified = ids.filter((id): id is number => typeof id === "number");
  } catch {
    return null;
  }
  if (reason === "awaiting-ask" && paused.parent_id === null && unverified.length > 0) {
    return {
      askId: `e${paused.eventId}`,
      argHash: argHash("verify", { unverifiedEventIds: unverified }),
      proposalEventId: -1,
      kind: "verification",
    };
  }
  if (paused.parent_id === null) return null;
  if (reason !== "awaiting-ask" && reason !== "awaiting-amendment") return null;
  const proposal = readProposalArgs(db, paused.parent_id);
  if (!proposal) return null;
  const amendment = reason === "awaiting-amendment";
  return {
    askId: pauseAskId(paused.parent_id, paused.eventId, paused.repeated),
    argHash: argHash(proposal.tool, proposal.args),
    proposalEventId: paused.parent_id,
    kind: amendment ? "amendment" : tool === "ask_user" ? "ask_user" : "tool",
    ...(askScope !== null ? { askScope } : {}),
    ...(irreversible ? { irreversible: true as const } : {}),
    tool: proposal.tool,
    ...(outsideRoot !== null ? { outsideRoot } : {}),
    ...(outsideItem ? { outsideItem } : {}),
    ...(mcpDefHash !== undefined ? { mcpDefHash } : {}),
    ...(effectiveEffectClass !== undefined ? { effectiveEffectClass } : amendment ? { effectClassMissing: true as const } : {}),
  };
}

export function logTurnEnded(deps: SessionDeps, session: SessionRecord, runId: string, status: string, program?: string): void {
  try {
    appendEvent(
      deps.db,
      session.sessionId,
      "session.turn_ended",
      { runId, status, ...(program !== undefined ? { program } : {}) },
      { actor: "kernel" },
    );
    if (deps.fanout.subscriberCount(session.sessionId) > 0) {
      appendEvent(deps.db, session.sessionId, "session.read", {}, { actor: "kernel" });
    }
  } finally {
    deps.sessions.get(session.sessionId);
  }
}
function restoreUnsent(deps: SessionDeps, session: SessionRecord, turn: ActiveTurn): boolean {
  const unsent = turn.unsent;
  if (!unsent || runWasSetUp(deps.db, turn.runId)) return false;
  session.btwNotes = [...unsent.notes, ...session.btwNotes];
  session.steerQueue = [...unsent.steers, ...session.steerQueue];
  if (unsent.message) session.steerQueue.push(unsent.message);
  if (unsent.compact) {
    session.pendingCompact = true;
    try {
      appendEvent(deps.db, session.sessionId, "session.compact_requested", {}, { actor: "kernel" });
    } catch {}
  }
  return true;
}

export function settleTurn(deps: SessionDeps, session: SessionRecord, runId: string, outcome: GraphRunOutcome): void {
  const turn = session.turn;
  if (!turn || turn.runId !== runId) return;
  if (outcome.status === "paused") {
    turn.phase = "waiting";
    turn.pendingAsk = extractPendingAsk(deps.db, runId);
    try {
      logTurnEnded(deps, session, runId, "paused");
    } catch (e) {
      console.error(`paused turn end log failed for ${session.sessionId}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (pausedForGood(deps, session, turn)) {
      releasePausedRun(deps, turn, outcome);
      session.turn = null;
      // Queued messages wait for the next one: starting them here could spend past a stop or hit the same busy project.
      restoreUnsent(deps, session, turn);
      if (!turn.controller.signal.aborted && !turn.stopping && session.turn === null && session.steerQueue.length === 0) {
        notifyTurnDone(session, turn.execBase.hooks, "failed");
      }
      return;
    }
    if (!turn.stopping && !turn.controller.signal.aborted && turn.pendingAsk) {
      notifyQuestion(deps, session, turn.execBase.hooks, runId, turn.pendingAsk);
    }
    applySessionAllow(deps, session);
    return;
  }
  let failure: unknown;
  let failed = false;
  try {
    logTurnEnded(deps, session, runId, outcome.status, outcome.status === "interrupted" ? turn.stoppedByProgram : undefined);
  } catch (e) {
    failure = e;
    failed = true;
  } finally {
    session.turn = null;
  }
  const restored = restoreUnsent(deps, session, turn);
  if (!restored && outcome.status !== "interrupted") {
    try {
      if (!drainHeld(deps, session) && session.steerQueue.length > 0) {
        startTurn(deps, session.sessionId, "", undefined, undefined, undefined, turn.clientId);
      }
    } catch (e) {
      console.error(`follow-up turn failed for ${session.sessionId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (!restored && outcome.status !== "interrupted" && !turn.controller.signal.aborted && !turn.stopping && session.turn === null && session.steerQueue.length === 0) {
    const turnMode = turn.execBase.mode === "plan" ? "plan" : "build";
    const nowMode = execMode(session);
    settleAndNotifyTurnDone(deps, session, turn.execBase.hooks, runId, outcome.status, {
      mode: turnMode === "plan" || nowMode === "plan" ? "plan" : "build",
      allowedRoots: turn.execBase.outsideRootPolicy?.allowedRoots,
      harnessRoot: turn.execBase.harnessRoot,
    });
  }
  if (failed) throw failure;
}

async function runTurn(
  deps: SessionDeps,
  session: SessionRecord,
  runId: string,
  text: string,
  previousRunId: string | null,
  handoverUntilSeq?: number,
  note?: string,
): Promise<void> {
  const turn = session.turn;
  if (!turn || turn.runId !== runId) return;
  try {
    await session.mcp?.waitPendingCloses();
    const planEnvelope = session.mode === "build" && session.envelopeRun ? carriedEnvelope(deps.db, session.envelopeRun) : undefined;
    const manifest = buildReActGraph({
      id: runId,
      tier: session.mode === "auto" ? "auto" : "direct",
      ...(planEnvelope ? { planEnvelope } : {}),
      prompt: text,
      verify: { verifierKind: "effects_hash" },
    });
    manifest.edges = [...manifest.edges, { from: "verify-1", to: "stop-1", when: "fail" }];
    const outcome = await runGraph(deps.db, runId, manifest, {
      ...turn.execBase,
      ...(previousRunId
        ? {
            handover: {
              fromRunId: previousRunId,
              ...(handoverUntilSeq === undefined ? {} : { untilSeq: handoverUntilSeq }),
              ...(note === undefined ? {} : { note }),
            },
          }
        : {}),
      signal: turn.controller.signal,
      stoppedByProgram: () => turn.stoppedByProgram,
      onDelta: (d) => {
        try {
          deps.fanout.publishDelta(session.sessionId, {
            sessionId: session.sessionId,
            turnId: runId,
            itemId: runId,
            stream: d.stream,
            chunk: d.chunk,
          });
        } catch {}
      },
    });
    settleTurn(deps, session, runId, outcome);
  } catch {
    if (session.turn?.runId === runId) {
      try {
        logTurnEnded(deps, session, runId, "error");
      } catch {
        // Nobody awaits a turn, so a throw here would be an unhandled rejection.
      } finally {
        session.turn = null;
      }
      restoreUnsent(deps, session, turn);
      if (!turn.controller.signal.aborted && !turn.stopping && session.turn === null && session.steerQueue.length === 0) {
        notifyTurnDone(session, turn.execBase.hooks, "error");
      }
    }
  } finally {
    reportMcpWarnings(session.mcp, (w) => console.warn(sanitizeCliText(w)));
  }
}

function turnRewindMemory(
  deps: SessionDeps,
  sessionId: string,
  runId: string,
  begun: { previousRunId: string | null; handoverUntilSeq?: number },
): string | undefined {
  if (begun.previousRunId === null || begun.handoverUntilSeq === undefined) return undefined;
  try {
    const owner = deps.db.query("SELECT run_id FROM proj_session_runs WHERE turn_run_id = ?").get(begun.previousRunId) as { run_id: string } | null;
    const memory = rewindMemory(deps.db, owner?.run_id ?? sessionId, begun.previousRunId, begun.handoverUntilSeq);
    if (memory === null) return undefined;
    appendEvent(deps.db, sessionId, "session.rewind_memory", { runId, attempts: memory.attempts, text: memory.text }, { actor: "kernel" });
    return memory.text;
  } catch {
    return undefined;
  }
}

export function startTurn(
  deps: SessionDeps,
  sessionId: string,
  extraText: string,
  extraOrigin: PromptOrigin = "human",
  skillCall?: { name: string; args?: string },
  extraProgram?: string,
  ownerClientId?: string,
): string | null {
  const session = requireSession(deps, sessionId);
  assertNotBusy(session);
  if (session.turn) throw jsonRpcError(ERROR_CODES.invalid_state, `turn ${session.turn.runId} is running`);
  const built = buildPrompt(session, extraText, extraOrigin, extraProgram);
  const text = built.text;
  if (text.trim().length === 0) return null;
  deps.sessions.ensureTitle(sessionId, extraText.length > 0 ? extraText : text);
  const forceCompaction = session.pendingCompact;
  const execBase = { ...turnExecBase(deps, session, { newTurn: true, ...(skillCall ? { keepNotices: true } : {}) }), ...(session.sessionGrants.length > 0 ? { seedGrants: [...session.sessionGrants] } : {}), turnCheckpoint: true as const, promptParts: built.parts, ...(forceCompaction ? { forceCompaction: true } : {}), ...(skillCall ? { skillCall } : {}) };
  const unsent: UnsentPrompt = {
    notes: session.btwNotes.map((n) => ({ ...n })),
    steers: session.steerQueue.map((s) => ({ ...s })),
    compact: forceCompaction,
    message: extraText.length > 0 ? { text: extraText, origin: extraOrigin, ...(extraProgram !== undefined ? { program: extraProgram } : {}) } : null,
  };
  const begun = deps.sessions.beginTurn(sessionId, ownerClientId !== undefined ? { clientId: ownerClientId } : undefined);
  session.btwNotes = [];
  session.steerQueue = [];
  session.pendingCompact = false;
  const runId = begun.runId;
  const controller = new AbortController();
  const turn: ActiveTurn = {
    runId,
    controller,
    phase: "running",
    pendingAsk: null,
    execBase,
    unsent,
    settled: Promise.resolve(),
    ...(ownerClientId !== undefined ? { clientId: ownerClientId } : {}),
  };
  session.turn = turn;
  const notes = [turnRewindMemory(deps, sessionId, runId, begun), heldNote(deps, session, runId)].filter((n) => n !== undefined);
  const memory = notes.length > 0 ? notes.join("\n\n") : undefined;
  turn.settled = Promise.resolve().then(() => runTurn(deps, session, runId, text, begun.previousRunId, begun.handoverUntilSeq, memory));
  return runId;
}

export function runStatus(db: Database, runId: string): string | null {
  try {
    const row = db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string } | null;
    return row?.status ?? null;
  } catch {
    return null;
  }
}

export async function stopAllTurns(sessions: SessionStore, timeoutMs: number): Promise<void> {
  const pending: Promise<void>[] = [];
  for (const session of sessions.all()) {
    const turn = session.turn;
    if (!turn || turn.phase === "waiting") continue;
    session.steerQueue = [];
    turn.stopping = true;
    turn.controller.abort();
    pending.push(turn.settled);
  }
  if (pending.length === 0) return;
  await Promise.race([Promise.allSettled(pending), new Promise((r) => setTimeout(r, timeoutMs))]);
}

export function interruptTurn(deps: SessionDeps, sessionId: string, program?: string): void {
  const session = requireSession(deps, sessionId);
  const turn = session.turn;
  if (!turn) {
    if (abortSessionSettleJanitor(session)) return;
    throw jsonRpcError(ERROR_CODES.invalid_state, `no turn is running for session ${sessionId}`);
  }
  if (!turn.controller.signal.aborted && program !== undefined) turn.stoppedByProgram = program;
  turn.controller.abort();
  if (turn.phase === "waiting" && runStatus(deps.db, turn.runId) === "paused") {
    endPausedRun(
      deps,
      turn.runId,
      { reason: "interrupted", ...(turn.stoppedByProgram !== undefined ? { program: turn.stoppedByProgram } : {}) },
      "user",
    );
    try {
      logTurnEnded(deps, session, turn.runId, "interrupted", turn.stoppedByProgram);
    } finally {
      session.turn = null;
    }
  }
}
