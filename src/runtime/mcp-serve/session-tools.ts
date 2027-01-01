import { resolve } from "node:path";
import type { DaemonConnection, SessionTracker } from "./daemon.ts";
import { turnChecks, type Checks } from "./checks.ts";
import { currentRunState, heldRunState, listHeld, toHeldView, type HeldView } from "./held.ts";
import type { Decision, QuestionView, RunState } from "./session-view.ts";

export const DEFAULT_WAIT_SECONDS = 20;
export const MAX_WAIT_SECONDS = 50;

export interface ChangedFile {
  path: string;
  added: number;
  removed: number;
}

export interface StateOutput {
  sessionId: string;
  state: RunState;
  answer?: string;
  reason?: string;
  checks?: Checks;
  testsChanged?: boolean;
  changedFiles?: ChangedFile[];
  changedFilesTotal?: number;
  questions?: QuestionView[];
  held?: HeldView[];
  costUsd?: number;
  steered?: boolean;
}

export interface AnswerOutput {
  sessionId: string;
  askId: string;
  accepted: true;
}

export interface AnswerHeldOutput {
  sessionId: string;
  heldId: string;
  accepted: true;
}

export interface ChatMessageOutput {
  role: "user" | "assistant";
  text: string;
  turnId: string;
}

export interface ReadSessionOutput {
  sessionId: string;
  messages: ChatMessageOutput[];
  nextCursor?: number;
}

export interface SessionListOutput {
  sessions: Record<string, unknown>[];
}

interface BuildStateOptions {
  stateOverride?: RunState;
  hideTurnFields?: boolean;
  steered?: boolean;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function waitMs(waitSeconds: number | undefined): number {
  const seconds = waitSeconds === undefined ? DEFAULT_WAIT_SECONDS : waitSeconds;
  return Math.round(Math.max(0, Math.min(MAX_WAIT_SECONDS, seconds)) * 1000);
}

async function buildState(connection: DaemonConnection, tracker: SessionTracker, opts: BuildStateOptions = {}): Promise<StateOutput> {
  const view = tracker.view;
  const got = await connection.request<{ session: { costUsd?: unknown } }>("sessions.get", { sessionId: tracker.sessionId });
  const held = await listHeld(connection, tracker.sessionId);
  const state = opts.stateOverride ?? heldRunState(view.runState(), held);
  const out: StateOutput = { sessionId: tracker.sessionId, state };
  if (typeof got.session.costUsd === "number") out.costUsd = got.session.costUsd;
  const questions = view.questions();
  if (questions.length > 0) out.questions = questions;
  if (held.length > 0) out.held = held.map(toHeldView);
  if (opts.steered !== undefined) out.steered = opts.steered;
  if (!opts.hideTurnFields) {
    if (view.answer !== undefined) out.answer = view.answer;
    if (view.reason !== undefined) out.reason = view.reason;
    if (view.turnId !== undefined && state !== "running" && state !== "idle") {
      const diff = await connection.request<{ files: { path: string; added: number; removed: number }[] }>("diff.get", {
        sessionId: tracker.sessionId,
        source: "turn",
        turnId: view.turnId,
      });
      const files = diff.files.map((f) => ({ path: f.path, added: f.added, removed: f.removed }));
      if (files.length > 0) {
        out.changedFiles = files.slice(0, 200);
        if (files.length > 200) out.changedFilesTotal = files.length;
      }
      const checks = await turnChecks(connection, tracker.sessionId, view.turnId, files.length > 0);
      if (checks !== undefined) {
        out.checks = checks.checks;
        if (checks.testsChanged === true) out.testsChanged = true;
      }
    }
  }
  return out;
}

interface WaitOptions {
  waitSeconds?: number;
  signal?: AbortSignal;
  optimisticRunning?: () => boolean;
  stateOf?: () => Promise<RunState>;
  done: (state: RunState, optimistic: boolean) => boolean;
  deadlineMs?: number;
}

async function waitForState(
  connection: DaemonConnection,
  tracker: SessionTracker,
  opts: WaitOptions,
): Promise<{ state: RunState; optimistic: boolean }> {
  const deadline = Date.now() + (opts.deadlineMs ?? waitMs(opts.waitSeconds));
  for (;;) {
    connection.assertTrackerLive(tracker);
    const version = tracker.version;
    const optimistic = opts.optimisticRunning?.() === true;
    const state: RunState = optimistic ? "running" : opts.stateOf ? await opts.stateOf() : tracker.view.runState();
    if (opts.done(state, optimistic)) return { state, optimistic };
    const remaining = deadline - Date.now();
    if (remaining <= 0 || opts.signal?.aborted === true) return { state, optimistic };
    if (tracker.version !== version) continue;
    await connection.waitForEvent(tracker, remaining, opts.signal);
    await new Promise<void>((resolveTick) => setImmediate(resolveTick));
  }
}

function notAccepted(what: string, outcome?: string): Error {
  return new Error(`${what} was not accepted (${outcome ?? "no longer open"}); it may already be answered`);
}

function optimisticUntilSeen(tracker: SessionTracker, turnId: string): () => boolean {
  let seen = false;
  return () => {
    seen ||= tracker.view.turnId === turnId || tracker.view.wasTurnCutByRewind(turnId);
    return !seen;
  };
}

async function waitQuestionGone(connection: DaemonConnection, tracker: SessionTracker, askId: string): Promise<void> {
  const deadline = Date.now() + 5000;
  for (;;) {
    if (tracker.view.question(askId) === undefined) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    try {
      connection.assertTrackerLive(tracker);
      await connection.waitForEvent(tracker, remaining);
    } catch {
      return;
    }
    await new Promise<void>((resolveTick) => setImmediate(resolveTick));
  }
}

export async function startRun(
  connection: DaemonConnection,
  input: { prompt: string; projectRoot: string; mode?: "plan" | "build" | "smart" | "auto"; model?: string; waitSeconds?: number },
  signal?: AbortSignal,
): Promise<StateOutput> {
  const created = await connection.request<{ session: { sessionId: string } }>("sessions.create", {
    projectRoot: input.projectRoot,
    mode: input.mode ?? "build",
    attended: true,
    ...(input.model !== undefined ? { model: input.model } : {}),
  });
  const sessionId = created.session.sessionId;
  const tracker = await connection.ensureSession(sessionId);
  const prompted = await connection.request<{ disposition?: unknown; turnId?: unknown }>("prompt", {
    sessionId,
    text: input.prompt,
  });
  if (prompted.disposition !== "started" || typeof prompted.turnId !== "string") {
    return await buildState(connection, tracker);
  }
  const expectedTurnId = prompted.turnId;
  const optimisticRunning = optimisticUntilSeen(tracker, expectedTurnId);
  const waited = await waitForState(connection, tracker, {
    ...(input.waitSeconds !== undefined ? { waitSeconds: input.waitSeconds } : {}),
    ...(signal !== undefined ? { signal } : {}),
    optimisticRunning,
    stateOf: () => currentRunState(connection, tracker),
    done: (state) => state !== "running",
  });
  return await buildState(connection, tracker, {
    ...(waited.optimistic ? { stateOverride: "running" as const, hideTurnFields: true } : {}),
  });
}

export async function sendMessage(
  connection: DaemonConnection,
  input: { sessionId: string; text: string; waitSeconds?: number },
  signal?: AbortSignal,
): Promise<StateOutput> {
  const before = await connection.ensureSession(input.sessionId);
  const beforeTurnId = before.view.turnId;
  const beforeActive = before.view.isTurnActive();
  const res = await connection.request<{ disposition?: unknown; turnId?: unknown }>("turn.steer", {
    sessionId: input.sessionId,
    text: input.text,
  });
  const tracker = await connection.ensureSession(input.sessionId);
  const disposition = res.disposition === "started" || res.disposition === "steered" ? res.disposition : undefined;
  const steered = disposition !== undefined ? disposition === "steered" : beforeActive;
  const startedTurnId = disposition === "started" && typeof res.turnId === "string" ? res.turnId : undefined;
  const optimisticRunning = steered
    ? undefined
    : startedTurnId !== undefined
      ? optimisticUntilSeen(tracker, startedTurnId)
      : (): boolean => tracker.view.turnId === beforeTurnId;
  const waited = await waitForState(connection, tracker, {
    ...(input.waitSeconds !== undefined ? { waitSeconds: input.waitSeconds } : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(optimisticRunning !== undefined ? { optimisticRunning } : {}),
    stateOf: () => currentRunState(connection, tracker),
    done: (state) => state !== "running",
  });
  return await buildState(connection, tracker, {
    steered,
    ...(waited.optimistic ? { stateOverride: "running" as const, hideTurnFields: true } : {}),
  });
}

export async function checkRun(
  connection: DaemonConnection,
  input: { sessionId: string; waitSeconds?: number },
  signal?: AbortSignal,
): Promise<StateOutput> {
  const tracker = await connection.ensureSession(input.sessionId);
  const waited = await waitForState(connection, tracker, {
    ...(input.waitSeconds !== undefined ? { waitSeconds: input.waitSeconds } : {}),
    ...(signal !== undefined ? { signal } : {}),
    stateOf: () => currentRunState(connection, tracker),
    done: (state) => state !== "running",
  });
  return await buildState(connection, tracker);
}

export async function stopRun(connection: DaemonConnection, input: { sessionId: string }): Promise<{ sessionId: string; stopped: true }> {
  const tracker = await connection.ensureSession(input.sessionId);
  await connection.request("turn.interrupt", { sessionId: input.sessionId });
  await waitForState(connection, tracker, {
    deadlineMs: 5000,
    done: (state) => state === "stopped" || state === "finished" || state === "failed",
  }).catch(() => undefined);
  return { sessionId: input.sessionId, stopped: true };
}

export async function answerQuestion(
  connection: DaemonConnection,
  input: {
    sessionId: string;
    askId: string;
    argHash?: string;
    decision?: Decision;
    answer?: string;
    reason?: string;
  },
): Promise<AnswerOutput> {
  const tracker = await connection.ensureSession(input.sessionId);
  const question = tracker.view.question(input.askId);
  if (!question) throw new Error(`question ${input.askId} is not open; it may already be answered`);
  if (question.kind === "ask_user") {
    if (input.answer === undefined || input.answer.length === 0) {
      throw new Error(`answer is required for ask_user question ${input.askId}`);
    }
    if (input.argHash !== undefined && question.argHash !== undefined && input.argHash !== question.argHash) {
      throw new Error("argHash does not match the question shown");
    }
    const res = await connection.request<{ accepted?: unknown; outcome?: string }>("askUser.respond", {
      sessionId: input.sessionId,
      askId: input.askId,
      answer: input.answer,
    });
    if (res.accepted !== true) throw notAccepted(`question ${input.askId}`, res.outcome);
    await waitQuestionGone(connection, tracker, input.askId);
    return { sessionId: input.sessionId, askId: input.askId, accepted: true };
  }
  if (input.argHash === undefined || input.argHash.length === 0) {
    throw new Error("argHash is required to answer an approval question");
  }
  if (input.decision === undefined) {
    throw new Error("decision is required to answer an approval question");
  }
  if (question.argHash !== undefined && input.argHash !== question.argHash) {
    throw new Error("argHash does not match the question shown");
  }
  const allowed = question.decisions ?? [];
  if (!allowed.includes(input.decision)) {
    throw new Error(`decision "${input.decision}" is not allowed for this question; allowed: ${allowed.join(", ")}`);
  }
  const res = await connection.request<{ accepted?: unknown; outcome?: string }>("approvals.respond", {
    sessionId: input.sessionId,
    askId: input.askId,
    argHash: input.argHash,
    decision: input.decision,
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
  });
  if (res.accepted !== true) throw notAccepted(`question ${input.askId}`, res.outcome);
  await waitQuestionGone(connection, tracker, input.askId);
  return { sessionId: input.sessionId, askId: input.askId, accepted: true };
}

export async function answerHeld(
  connection: DaemonConnection,
  input: { sessionId: string; heldId: string; argHash: string; decision: "yes" | "no"; reason?: string },
): Promise<AnswerHeldOutput> {
  const held = await listHeld(connection, input.sessionId);
  const action = held.find((h) => h.heldId === input.heldId);
  if (!action || action.state !== "waiting") {
    throw new Error(`held action ${input.heldId} is not waiting; it may already be answered`);
  }
  if (action.argHash !== input.argHash) throw new Error("argHash does not match the held action shown");
  const res = await connection.request<{ results?: { heldId: string; outcome: string }[] }>("held.respond", {
    sessionId: input.sessionId,
    answers: [
      {
        heldId: input.heldId,
        argHash: input.argHash,
        decision: input.decision,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      },
    ],
  });
  const result = res.results?.find((r) => r.heldId === input.heldId);
  if (!result || result.outcome !== "accepted") throw notAccepted(`held action ${input.heldId}`, result?.outcome);
  return { sessionId: input.sessionId, heldId: input.heldId, accepted: true };
}

export async function listSessions(
  connection: DaemonConnection,
  input: { projectRoot?: string; limit?: number },
): Promise<{ sessions: Record<string, unknown>[] }> {
  if (input.projectRoot === undefined) {
    const res = await connection.request<{ sessions: Record<string, unknown>[] }>("sessions.list", {
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
    return { sessions: res.sessions };
  }
  const want = resolve(input.projectRoot);
  const same = (a: unknown): boolean => {
    if (typeof a !== "string") return false;
    const have = resolve(a);
    return process.platform === "win32" ? have.toLowerCase() === want.toLowerCase() : have === want;
  };
  const wantCount = input.limit ?? 100;
  const matches: Record<string, unknown>[] = [];
  let before: string | undefined;
  for (;;) {
    const res = await connection.request<{ sessions: Record<string, unknown>[]; next?: string }>("sessions.list", {
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(before !== undefined ? { before } : {}),
    });
    for (const row of res.sessions) {
      if (same(row["projectRoot"])) matches.push(row);
      if (matches.length >= wantCount) return { sessions: matches };
    }
    if (res.next === undefined) return { sessions: matches };
    before = res.next;
  }
}

export async function readSession(
  connection: DaemonConnection,
  input: { sessionId: string; cursor?: number | string; limit?: number },
): Promise<ReadSessionOutput> {
  const tracker = await connection.ensureSession(input.sessionId);
  let offset = 0;
  if (input.cursor !== undefined) {
    const raw = typeof input.cursor === "number" ? input.cursor : /^\d+$/.test(input.cursor) ? Number(input.cursor) : NaN;
    if (!Number.isInteger(raw) || raw < 0) throw new Error(`invalid cursor: ${String(input.cursor)}`);
    offset = raw;
  }
  const limit = input.limit ?? 100;
  const messages = tracker.view.messages();
  const page = messages
    .slice(offset, offset + limit)
    .map((m) => ({ role: m.role, text: m.text, turnId: m.turnId }));
  const next = offset + limit < messages.length ? offset + limit : undefined;
  return {
    sessionId: input.sessionId,
    messages: page,
    ...(next !== undefined ? { nextCursor: next } : {}),
  };
}

export function errorMessage(e: unknown): string {
  return messageOf(e);
}
