import type { EngineHooks } from "../../graph/engine/hook-guard.ts";
import { sendNotify, type NotifyEvent } from "../../hooks/notify.ts";
import { HOOK_MAX_TIMEOUT_MS, type NotifyMoment } from "../../hooks/types.ts";
import { sanitizeCliText } from "../../runtime/cli-sanitize.ts";
import { warnUnapprovedHooks } from "../../runtime/hooks-home.ts";
import { askTitle } from "../ask-title.ts";
import { toolTitle } from "../project-items.ts";
import type { PendingAsk, SessionRecord } from "./store.ts";
import { readProposalArgs, type SessionDeps } from "./turns.ts";

interface SessionHookState {
  readonly seenWarnings: Set<string>;
  readonly warnedQuestions: Set<string>;
  readonly pendingNotifies: Set<Promise<void>>;
  readonly notifyControllers: Set<AbortController>;
  maxNotifyTimeoutMs: number;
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
      maxNotifyTimeoutMs: 0,
    };
    sessionStates.set(session, state);
  }
  return state;
}

export function hookWarningSetFor(session: SessionRecord): Set<string> {
  return stateFor(session).seenWarnings;
}

function defaultWarn(message: string): void {
  console.error(sanitizeCliText(message));
}

function maxApprovedNotifyTimeoutMs(hooks: EngineHooks, moment: NotifyMoment): number {
  let maxMs = 0;
  try {
    for (const use of hooks.set.look("notify", { moment })) {
      if (use.state === "approved" && use.hook.timeoutMs > maxMs) {
        maxMs = use.hook.timeoutMs;
      }
    }
  } catch {
    return 0;
  }
  return maxMs;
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
  const maxMs = maxApprovedNotifyTimeoutMs(hooks, event.event);
  if (maxMs <= 0) return;
  const controller = new AbortController();
  state.notifyControllers.add(controller);
  if (maxMs > state.maxNotifyTimeoutMs) state.maxNotifyTimeoutMs = maxMs;
  const task = sendNotify(hooks.set, hooks.launcher, event, {
    warn: onWarning,
    signal: controller.signal,
  })
    .catch(() => undefined)
    .finally(() => {
      state.pendingNotifies.delete(task);
      state.notifyControllers.delete(controller);
      if (state.pendingNotifies.size === 0) state.maxNotifyTimeoutMs = 0;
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

export async function waitSessionNotifies(
  session: SessionRecord,
  timeoutMs?: number,
): Promise<{ waited: boolean }> {
  const state = sessionStates.get(session);
  if (!state || state.pendingNotifies.size === 0) return { waited: false };
  const baseLimit = state.maxNotifyTimeoutMs > 0 ? state.maxNotifyTimeoutMs + 500 : HOOK_MAX_TIMEOUT_MS + 500;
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
