import { readHookConfig } from "../config/hooks.ts";
import { isFolderTrusted } from "../config/folder-trust.ts";
import type { EngineHooks } from "../graph/engine/hook-guard.ts";
import { HookSet } from "../hooks/set.ts";
import { notifyWaitLimitMs, sendNotify, type NotifyEvent } from "../hooks/notify.ts";
import type { HookJob } from "../hooks/types.ts";
import { closeLanguageServers } from "../index/lsp/manager.ts";
import { OutsideApprovals } from "../outside/approvals.ts";
import type { OutsideItem } from "../outside/item.ts";
import { OutsideLauncher } from "../outside/launch.ts";
import type { EngineLsp } from "./lsp-home.ts";

export interface OpenEngineHooksOptions {
  stateDir: string;
  projectRoot: string;
  approvals?: OutsideApprovals;
  launcher?: OutsideLauncher;
  seenWarnings?: Set<string>;
  onWarning?: (message: string) => void;
}

const ownedLaunchers = new WeakSet<OutsideLauncher>();
const closingLaunchers = new WeakMap<OutsideLauncher, Promise<void>>();
const reportedWarnings = new WeakMap<HookSet, Set<string>>();

export function hookOutsideItemsForProject(stateDir: string, projectRoot: string): OutsideItem[] {
  return readHookConfig({ projectRoot, stateDir })?.hooks.map((h) => h.item) ?? [];
}

export function reportHookWarnings(
  hooks: EngineHooks | undefined,
  onWarning?: (message: string) => void,
  seen?: Set<string>,
): void {
  if (!hooks || !onWarning) return;
  let target = seen;
  if (!target) {
    target = reportedWarnings.get(hooks.set);
    if (!target) {
      target = new Set<string>();
      reportedWarnings.set(hooks.set, target);
    }
  }
  for (const warning of hooks.set.warnings) {
    if (target.has(warning)) continue;
    target.add(warning);
    try {
      onWarning(warning);
    } catch {}
  }
}

export function warnUnapprovedHooks(
  hooks: EngineHooks | undefined,
  job: HookJob,
  opts: {
    moment?: string;
    seen?: Set<string>;
    onWarning?: (message: string) => void;
  },
): void {
  if (!hooks || !opts.onWarning) return;
  let uses;
  try {
    uses = hooks.set.look(job, opts.moment ? { moment: opts.moment } : undefined);
  } catch {
    return;
  }
  for (const use of uses) {
    if (use.state === "approved") continue;
    const name = use.state === "new" ? use.hook.item.name : use.name;
    const key = use.state === "new" ? `off:${job}:new:${name}` : `off:${job}:changed:${name}:${use.why}`;
    if (opts.seen?.has(key)) continue;
    opts.seen?.add(key);
    const message =
      use.state === "new"
        ? `The ${job} hook ${name} is off because it has not been approved; run "koichi outside approve hook ${name}" to turn it on.`
        : use.hook === null
          ? `The ${job} hook ${name} is off (${use.why}).`
          : `The ${job} hook ${name} is off (${use.why}); run "koichi outside approve hook ${name}" to turn it on.`;
    try {
      opts.onWarning(message);
    } catch {}
  }
}

export function warnSkippedSettledJanitors(
  hooks: EngineHooks | undefined,
  onWarning: ((message: string) => void) | undefined,
): void {
  if (!hooks || !onWarning) return;
  const names: string[] = [];
  try {
    for (const use of hooks.set.look("janitor", { moment: "settled" })) {
      if (use.state === "approved") names.push(use.hook.item.name);
    }
  } catch {
    return;
  }
  if (names.length === 0) return;
  const list = names.join(", ");
  const message =
    names.length === 1
      ? `The settled janitor hook ${list} was skipped: settled janitors run after chat turns, not after graph runs.`
      : `The settled janitor hooks ${list} were skipped: settled janitors run after chat turns, not after graph runs.`;
  try {
    onWarning(message);
  } catch {}
}

export function openEngineHooksForProject(opts: OpenEngineHooksOptions): EngineHooks | undefined {
  const approvals = opts.approvals ?? new OutsideApprovals(opts.stateDir);
  const ownsLauncher = opts.launcher === undefined;
  const launcher = opts.launcher ?? new OutsideLauncher({ stateDir: opts.stateDir, approvals });
  const trustedFolder = isFolderTrusted(opts.stateDir, opts.projectRoot);
  const set = HookSet.open({
    projectRoot: opts.projectRoot,
    stateDir: opts.stateDir,
    launcher,
    approvals,
    trustedFolder,
  });
  if (!set) {
    if (ownsLauncher) void launcher.close().catch(() => undefined);
    return undefined;
  }
  if (ownsLauncher) ownedLaunchers.add(launcher);
  const hooks: EngineHooks = { set, launcher, trustedFolder };
  reportHookWarnings(hooks, opts.onWarning, opts.seenWarnings);
  return hooks;
}

export async function sendCliNotify(
  hooks: EngineHooks | undefined,
  event: NotifyEvent,
  opts?: { onWarning?: (message: string) => void; signal?: AbortSignal },
): Promise<void> {
  if (!hooks || opts?.signal?.aborted) return;
  warnUnapprovedHooks(hooks, "notify", { moment: event.event, onWarning: opts?.onWarning });
  const timeouts: number[] = [];
  try {
    for (const use of hooks.set.look("notify", { moment: event.event })) {
      if (use.state === "approved" && use.hook.timeoutMs > 0) timeouts.push(use.hook.timeoutMs);
    }
  } catch {
    return;
  }
  const cap = notifyWaitLimitMs(timeouts);
  if (cap <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, cap);
  });
  try {
    await Promise.race([
      sendNotify(hooks.set, hooks.launcher, event, {
        ...(opts?.onWarning ? { warn: opts.onWarning } : {}),
        ...(opts?.signal ? { signal: opts.signal } : {}),
      }).catch(() => undefined),
      deadline,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function sendCliOutcomeNotify(
  hooks: EngineHooks | undefined,
  opts: {
    runId: string;
    projectRoot: string;
    status: string;
    pauseReason?: string;
    onWarning?: (message: string) => void;
    signal?: AbortSignal;
  },
): Promise<void> {
  if (!hooks || opts.status === "interrupted" || opts.signal?.aborted) return;
  const isQuestion = opts.status === "paused" && (opts.pauseReason === "awaiting-ask" || opts.pauseReason === "awaiting-amendment");
  const event = isQuestion ? "question" : opts.status === "failed" || opts.status === "timed_out" || opts.status === "paused" ? "failed" : "settled";
  await sendCliNotify(
    hooks,
    {
      event,
      session: opts.runId,
      project: opts.projectRoot,
      status: opts.status,
      title: event === "question" ? opts.pauseReason ?? "question" : opts.status,
    },
    {
      ...(opts.onWarning ? { onWarning: opts.onWarning } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    },
  );
}

export async function closeHooks(hooks: EngineHooks | undefined): Promise<void> {
  if (!hooks || !ownedLaunchers.has(hooks.launcher)) return;
  let closing = closingLaunchers.get(hooks.launcher);
  if (!closing) {
    closing = hooks.launcher.close().catch(() => undefined);
    closingLaunchers.set(hooks.launcher, closing);
  }
  await closing;
}

export interface SignalCleanupTarget {
  on(signal: "SIGINT" | "SIGTERM", listener: () => void): void;
  off(signal: "SIGINT" | "SIGTERM", listener: () => void): void;
  kill(signal: "SIGINT" | "SIGTERM"): void;
}

const PROCESS_SIGNAL_TARGET: SignalCleanupTarget = {
  on: (signal, listener) => {
    process.on(signal, listener);
  },
  off: (signal, listener) => {
    process.off(signal, listener);
  },
  kill: (signal) => {
    process.kill(process.pid, signal);
  },
};

export function installSignalCleanup(
  close: () => Promise<void>,
  target: SignalCleanupTarget = PROCESS_SIGNAL_TARGET,
  beforeClose?: () => void,
): () => void {
  const handlers = new Map<"SIGINT" | "SIGTERM", () => void>();
  let stopping = false;
  const removeAll = (): void => {
    for (const [signal, handler] of handlers) target.off(signal, handler);
    handlers.clear();
  };
  const onSignal = (signal: "SIGINT" | "SIGTERM"): void => {
    if (stopping) return;
    stopping = true;
    try {
      beforeClose?.();
    } catch {}
    void Promise.resolve()
      .then(close)
      .catch(() => undefined)
      .finally(() => {
        removeAll();
        target.kill(signal);
      });
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    const handler = (): void => onSignal(signal);
    handlers.set(signal, handler);
    target.on(signal, handler);
  }
  return removeAll;
}

export interface RunWithHooksCleanupOptions {
  lsp?: Pick<EngineLsp, "config"> | undefined;
  closeLanguageServers?: () => Promise<void>;
  signalTarget?: SignalCleanupTarget;
}

export async function runWithHooksCleanup<T>(
  hooks: EngineHooks | undefined,
  fn: (signal?: AbortSignal) => Promise<T>,
  opts?: RunWithHooksCleanupOptions,
): Promise<T> {
  const closeServers =
    opts?.lsp?.config.enabled === true ? (opts.closeLanguageServers ?? closeLanguageServers) : undefined;
  if (!hooks) {
    if (!closeServers) return fn(undefined);
    const controller = new AbortController();
    const remove = installSignalCleanup(closeServers, opts?.signalTarget ?? PROCESS_SIGNAL_TARGET, () => {
      controller.abort();
    });
    try {
      return await fn(controller.signal);
    } finally {
      remove();
    }
  }
  const controller = new AbortController();
  const target = opts?.signalTarget ?? PROCESS_SIGNAL_TARGET;
  let serversClosing: Promise<void> | undefined;
  const stop = (): void => {
    controller.abort();
    void closeHooks(hooks);
    if (closeServers && !serversClosing) {
      serversClosing = Promise.resolve()
        .then(closeServers)
        .catch(() => undefined);
    }
  };
  // Each handler goes after its first signal, so a second Ctrl+C still ends a run that ignores the abort.
  const onInt = (): void => {
    target.off("SIGINT", onInt);
    stop();
  };
  const onTerm = (): void => {
    target.off("SIGTERM", onTerm);
    stop();
  };
  target.on("SIGINT", onInt);
  target.on("SIGTERM", onTerm);
  try {
    return await fn(controller.signal);
  } finally {
    target.off("SIGINT", onInt);
    target.off("SIGTERM", onTerm);
    await closeHooks(hooks);
    if (serversClosing) await serversClosing;
  }
}
