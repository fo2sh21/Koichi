import { appendEvent } from "../../core/event-log.ts";
import { acquireWorkspaceLease, releaseWorkspaceLease, WorkspaceLeaseConflictError } from "../../core/lease.ts";
import type { EngineHooks } from "../../graph/engine/hook-guard.ts";
import { recordJanitorChanges, takeJanitorPreSnapshot } from "../../graph/engine/hook-janitor-record.ts";
import { runJanitors, type JanitorResult } from "../../hooks/janitor.ts";
import { notifyWaitLimitMs, sendNotify, type NotifyEvent } from "../../hooks/notify.ts";
import { HOOK_MAX_TIMEOUT_MS, type NotifyMoment } from "../../hooks/types.ts";
import { sanitizeCliText } from "../../runtime/cli-sanitize.ts";
import { warnUnapprovedHooks } from "../../runtime/hooks-home.ts";
import { containedIn, norm, rootRealOf } from "../../tools/paths.ts";
import { askTitle } from "../ask-title.ts";
import { toolTitle } from "../project-items.ts";
import type { PendingAsk, SessionRecord, SessionStore } from "./store.ts";
import { readProposalArgs, sessionRegistry, type SessionDeps } from "./turns.ts";

interface SettlingJanitor {
  readonly runId: string;
  readonly controller: AbortController;
  readonly promise: Promise<void>;
}

interface SessionHookState {
  readonly seenWarnings: Set<string>;
  readonly warnedQuestions: Set<string>;
  readonly pendingNotifies: Set<Promise<void>>;
  readonly notifyControllers: Set<AbortController>;
  maxNotifyWaitMs: number;
  settling: SettlingJanitor | null;
}

const sessionStates = new WeakMap<SessionRecord, SessionHookState>();

function stateFor(session: SessionRecord): SessionHookState {
  let state = sessionStates.get(session);
  if (!state) {
    state = {
      seenWarnings: new Set<string>(),
      warnedQuestions: new Set<string>(),
      pendingNotifies: new Set<Promise<void>>(),
      notifyControllers: new Set<AbortController>(),
      maxNotifyWaitMs: 0,
      settling: null,
    };
    sessionStates.set(session, state);
  }
  return state;
}

export function hookWarningSetFor(session: SessionRecord): Set<string> {
  return stateFor(session).seenWarnings;
}

function defaultWarn(message: string): void {
  console.warn(sanitizeCliText(message));
}

function approvedNotifyWaitLimitMs(hooks: EngineHooks, moment: NotifyMoment): number {
  const timeouts: number[] = [];
  try {
    for (const use of hooks.set.look("notify", { moment })) {
      if (use.state === "approved" && use.hook.timeoutMs > 0) {
        timeouts.push(use.hook.timeoutMs);
      }
    }
  } catch {
    return 0;
  }
  return notifyWaitLimitMs(timeouts);
}

export function fireSessionNotify(
  session: SessionRecord,
  hooks: EngineHooks | undefined,
  event: NotifyEvent,
  onWarning: (message: string) => void = defaultWarn,
): void {
  if (!hooks) return;
  const state = stateFor(session);
  warnUnapprovedHooks(hooks, "notify", { moment: event.event, seen: state.seenWarnings, onWarning });
  const waitLimitMs = approvedNotifyWaitLimitMs(hooks, event.event);
  if (waitLimitMs <= 0) return;
  const controller = new AbortController();
  state.notifyControllers.add(controller);
  if (waitLimitMs > state.maxNotifyWaitMs) state.maxNotifyWaitMs = waitLimitMs;
  const task = sendNotify(hooks.set, hooks.launcher, event, {
    warn: onWarning,
    signal: controller.signal,
  })
    .catch(() => undefined)
    .finally(() => {
      state.pendingNotifies.delete(task);
      state.notifyControllers.delete(controller);
      if (state.pendingNotifies.size === 0) state.maxNotifyWaitMs = 0;
    });
  state.pendingNotifies.add(task);
}

export function notifyQuestion(
  deps: SessionDeps,
  session: SessionRecord,
  hooks: EngineHooks | undefined,
  runId: string,
  ask: PendingAsk,
  onWarning: (message: string) => void = defaultWarn,
): void {
  if (!hooks) return;
  const state = stateFor(session);
  const key = `${runId}:${ask.askId}`;
  if (state.warnedQuestions.has(key)) return;
  state.warnedQuestions.add(key);
  let title: string;
  if (ask.kind === "verification") {
    title = "verification needs approval";
  } else if (ask.outsideItem?.kind === "hook") {
    title = `hook ${ask.outsideItem.name}`;
  } else {
    const tool = ask.tool ?? ask.kind;
    const proposal = ask.proposalEventId >= 0 ? readProposalArgs(deps.db, ask.proposalEventId) : null;
    title = askTitle(tool, proposal ? toolTitle(tool, proposal.args) : "", ask.askScope);
  }
  fireSessionNotify(
    session,
    hooks,
    {
      event: "question",
      session: session.sessionId,
      project: session.projectRoot,
      status: "paused",
      title,
    },
    onWarning,
  );
}

export function notifyTurnDone(
  session: SessionRecord,
  hooks: EngineHooks | undefined,
  status: string,
  onWarning: (message: string) => void = defaultWarn,
): void {
  if (!hooks) return;
  const event: NotifyMoment = status === "failed" || status === "timed_out" || status === "error" ? "failed" : "settled";
  fireSessionNotify(
    session,
    hooks,
    {
      event,
      session: session.sessionId,
      project: session.projectRoot,
      status,
      title: session.title ?? status,
    },
    onWarning,
  );
}

export function hasActiveSettleJanitor(session: SessionRecord): boolean {
  return sessionStates.get(session)?.settling !== null && sessionStates.get(session)?.settling !== undefined;
}

function projectRootsOverlap(a: string, b: string): boolean {
  const realA = rootRealOf(a);
  const realB = rootRealOf(b);
  if (realA && realB) {
    return containedIn(realA, realB) || containedIn(realB, realA);
  }
  return norm(a) === norm(b);
}

export async function waitProjectSettleJanitors(sessions: SessionStore, projectRoot: string): Promise<void> {
  for (const live of sessions.liveSessions()) {
    if (hasActiveSettleJanitor(live) && projectRootsOverlap(live.projectRoot, projectRoot)) {
      await waitSessionSettling(live);
    }
  }
}

export async function waitSessionSettling(session: SessionRecord, timeoutMs?: number): Promise<void> {
  const state = sessionStates.get(session);
  while (state?.settling) {
    const active = state.settling;
    if (timeoutMs === undefined) {
      await active.promise;
      if (state.settling === active) return;
      continue;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    try {
      await Promise.race([active.promise, deadline]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    return;
  }
}

export async function stopSessionSettleJanitor(session: SessionRecord, timeoutMs = 2_000): Promise<void> {
  const settling = sessionStates.get(session)?.settling;
  if (!settling) return;
  try {
    settling.controller.abort();
  } catch {}
  await waitSessionSettling(session, timeoutMs);
}

export function abortSessionSettleJanitor(session: SessionRecord): boolean {
  const settling = sessionStates.get(session)?.settling;
  if (!settling) return false;
  try {
    settling.controller.abort();
  } catch {}
  return true;
}

function warnSessionJanitor(deps: SessionDeps, session: SessionRecord, message: string, extra: Record<string, unknown> = {}, onWarning: (message: string) => void = defaultWarn): void {
  onWarning(message);
  try {
    appendEvent(deps.db, session.sessionId, "loop.warn", { kind: "hook_janitor", message, ...extra }, { actor: "kernel" });
  } catch {}
}

export function settleAndNotifyTurnDone(
  deps: SessionDeps,
  session: SessionRecord,
  hooks: EngineHooks | undefined,
  runId: string,
  status: string,
  opts: {
    mode: "plan" | "build";
    allowedRoots?: readonly string[];
    harnessRoot?: string;
    onWarning?: (message: string) => void;
  },
): void {
  if (!hooks) return;
  const onWarning = opts.onWarning ?? defaultWarn;
  const isFailed = status === "failed" || status === "timed_out" || status === "error";
  if (isFailed || opts.mode === "plan" || !hooks.trustedFolder) {
    notifyTurnDone(session, hooks, status, onWarning);
    return;
  }
  const state = stateFor(session);
  warnUnapprovedHooks(hooks, "janitor", { moment: "settled", seen: state.seenWarnings, onWarning });
  let approvedTimeoutMs = 0;
  try {
    for (const use of hooks.set.look("janitor", { moment: "settled" })) {
      if (use.state === "approved") approvedTimeoutMs += use.hook.timeoutMs;
    }
  } catch {
    notifyTurnDone(session, hooks, status, onWarning);
    return;
  }
  if (approvedTimeoutMs <= 0) {
    notifyTurnDone(session, hooks, status, onWarning);
    return;
  }
  const controller = new AbortController();
  const runSettle = async (): Promise<void> => {
    const onWarn = (msg: string, extra?: Record<string, unknown>) => warnSessionJanitor(deps, session, msg, extra, onWarning);
    try {
      const rootReal = rootRealOf(session.projectRoot);
      if (!rootReal) {
        onWarn("Settle hook did not run because the project folder could not be checked.");
        return;
      }
      let lease;
      try {
        lease = acquireWorkspaceLease(deps.db, runId, [rootReal], { stateDir: deps.stateDir });
      } catch (e) {
        if (e instanceof WorkspaceLeaseConflictError) {
          onWarn("Settle hook skipped because the folder is busy.");
        } else {
          onWarn(`Settle hook did not run: ${e instanceof Error ? e.message : String(e)}`);
        }
        return;
      }
      try {
        const pre = await takeJanitorPreSnapshot({
          db: deps.db,
          runId,
          projectRoot: session.projectRoot,
          rootReal,
          stateDir: deps.stateDir,
          harnessRoot: opts.harnessRoot,
          registry: sessionRegistry(deps, session),
          label: "Settle hook",
          onWarn,
        });
        if (!pre) return;
        const results: JanitorResult[] = [];
        try {
          await runJanitors(
            hooks.set,
            hooks.launcher,
            { event: "settled", session: session.sessionId, project: session.projectRoot, files: [] },
            { stateDir: deps.stateDir, signal: controller.signal },
            results,
          );
        } catch (e) {
          if (!controller.signal.aborted) {
            onWarn(`Settle hook failed unexpectedly: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        for (const r of results) {
          if (!r.ok) {
            onWarn(r.detail ?? `The janitor hook ${r.name} failed.`, {
              hook: r.name,
              hash: r.hash,
              ...(r.outputFile ? { outputFile: r.outputFile } : {}),
            });
          }
        }
        await recordJanitorChanges({
          db: deps.db,
          runId,
          when: "settled",
          label: "Settle hook",
          projectRoot: session.projectRoot,
          rootReal,
          stateDir: deps.stateDir,
          harnessRoot: opts.harnessRoot,
          allowedRoots: opts.allowedRoots,
          registry: sessionRegistry(deps, session),
          beforeSnap: pre.beforeSnap,
          preEventId: pre.preEventId,
          results,
          onWarn,
        });
      } finally {
        releaseWorkspaceLease(deps.db, runId, lease);
      }
    } finally {
      if (state.settling?.controller === controller) state.settling = null;
      if (!controller.signal.aborted) {
        notifyTurnDone(session, hooks, status, onWarning);
      }
    }
  };
  const promise = Promise.resolve().then(runSettle).catch(() => undefined);
  state.settling = { runId, controller, promise };
}

export async function waitSessionNotifies(
  session: SessionRecord,
  timeoutMs?: number,
): Promise<{ waited: boolean }> {
  const state = sessionStates.get(session);
  if (!state) return { waited: false };
  let waited = false;
  if (state.settling) {
    waited = true;
    await waitSessionSettling(session, timeoutMs);
  }
  if (state.pendingNotifies.size === 0) return { waited };
  const baseLimit = state.maxNotifyWaitMs > 0 ? state.maxNotifyWaitMs : HOOK_MAX_TIMEOUT_MS + 500;
  const cap = Math.min(timeoutMs ?? baseLimit, HOOK_MAX_TIMEOUT_MS + 500);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, cap);
  });
  try {
    await Promise.race([Promise.allSettled([...state.pendingNotifies]), deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  return { waited: true };
}

export async function stopSessionHookWork(session: SessionRecord, timeoutMs = 2_000): Promise<void> {
  await Promise.allSettled([
    stopSessionSettleJanitor(session, timeoutMs),
    stopSessionNotifies(session, timeoutMs),
  ]);
}

export async function stopSessionNotifies(session: SessionRecord, timeoutMs = 2_000): Promise<void> {
  const state = sessionStates.get(session);
  if (!state) return;
  for (const controller of state.notifyControllers) {
    try {
      controller.abort();
    } catch {}
  }
  if (state.pendingNotifies.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([Promise.allSettled([...state.pendingNotifies]), deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
