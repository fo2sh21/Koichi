import { NotApprovedError, OutsideRunError, type OutsideLauncher } from "../outside/launch.ts";
import { OutsideItemError } from "../outside/item.ts";
import { cleanReason, saveHookOutput } from "./output.ts";
import type { HookSet, HookUse } from "./set.ts";
import type { JanitorMoment } from "./types.ts";

export interface JanitorEvent {
  readonly event: JanitorMoment;
  readonly session: string;
  readonly project: string;
  readonly files: readonly string[];
}

export interface JanitorOptions {
  readonly stateDir: string;
  readonly signal?: AbortSignal;
}

export interface JanitorResult {
  readonly name: string;
  readonly hash: string;
  readonly ok: boolean;
  readonly detail?: string;
  readonly outputFile?: string;
}

type ApprovedJanitor = Extract<HookUse, { state: "approved" }>;

function abortError(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  const err = new Error("aborted");
  err.name = "AbortError";
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

function payloadFor(event: JanitorEvent): string {
  return JSON.stringify({
    event: event.event,
    session: event.session,
    project: event.project,
    files: event.files,
  });
}

function failureDetail(name: string, e: unknown): { detail: string; output: string } {
  if (e instanceof OutsideRunError) {
    const output = [e.stdout, e.stderrTail].filter((part) => part.length > 0).join("\n");
    if (e.cause === "timeout") {
      return { detail: `The janitor hook ${name} did not finish in time.`, output };
    }
    if (e.cause === "output") {
      return { detail: `The janitor hook ${name} wrote too much output.`, output };
    }
    if (e.message.includes("approval was removed")) {
      return { detail: `The janitor hook ${name} stopped because its approval was removed.`, output };
    }
    if (e.message.includes("it changed since it was approved")) {
      return { detail: `The janitor hook ${name} stopped because it changed since it was approved.`, output };
    }
    if (e.message.includes("shutting down")) {
      return { detail: `The janitor hook ${name} stopped because Koichi is shutting down.`, output };
    }
    return { detail: `The janitor hook ${name} failed: ${cleanReason(e.message)}`, output };
  }
  if (e instanceof NotApprovedError) {
    return { detail: `The janitor hook ${name} is no longer approved and did not run.`, output: "" };
  }
  if (e instanceof OutsideItemError) {
    return { detail: `The janitor hook ${name} could not run: ${cleanReason(e.message)}`, output: "" };
  }
  const message = e instanceof Error ? e.message : String(e);
  return { detail: `The janitor hook ${name} failed: ${cleanReason(message)}`, output: "" };
}

export async function runJanitors(
  set: HookSet,
  launcher: OutsideLauncher,
  event: JanitorEvent,
  opts: JanitorOptions,
  results: JanitorResult[] = [],
): Promise<JanitorResult[]> {
  throwIfAborted(opts.signal);
  let uses: readonly HookUse[];
  try {
    uses = set.look("janitor", { moment: event.event });
  } catch {
    return results;
  }
  throwIfAborted(opts.signal);
  const approved = uses.filter((use): use is ApprovedJanitor => use.state === "approved");
  if (approved.length === 0) return results;
  let payload: string;
  try {
    payload = payloadFor(event);
  } catch (e) {
    const message = cleanReason(e instanceof Error ? e.message : String(e));
    results.push(
      ...approved.map((use) => ({
        name: use.hook.item.name,
        hash: use.hash,
        ok: false,
        detail: `The janitor hooks could not run: ${message}`,
      })),
    );
    return results;
  }
  for (const use of approved) {
    throwIfAborted(opts.signal);
    const name = use.hook.item.name;
    let ranHash = use.hash;
    try {
      const result = await launcher.run(use.hook.item, {
        sessionId: event.session,
        projectRoot: event.project,
        limitMs: use.hook.timeoutMs,
        ...(opts.signal ? { signal: opts.signal } : {}),
        input: payload,
      });
      ranHash = result.hash;
      if (opts.signal?.aborted) throw abortError(opts.signal);
      if (result.hash !== use.hash) {
        results.push({
          name,
          hash: result.hash,
          ok: false,
          detail: `The janitor hook ${name} changed while it was being started.`,
        });
        continue;
      }
      results.push({ name, hash: use.hash, ok: true });
    } catch (e) {
      if (opts.signal?.aborted) {
        const failure = failureDetail(name, e);
        const outputFile = failure.output.length > 0 ? saveHookOutput(opts.stateDir, "janitor", name, failure.output) : null;
        results.push({
          name,
          hash: ranHash,
          ok: false,
          detail: failure.detail,
          ...(outputFile ? { outputFile } : {}),
        });
        throw abortError(opts.signal);
      }
      const failure = failureDetail(name, e);
      const outputFile = failure.output.length > 0 ? saveHookOutput(opts.stateDir, "janitor", name, failure.output) : null;
      results.push({
        name,
        hash: use.hash,
        ok: false,
        detail: failure.detail,
        ...(outputFile ? { outputFile } : {}),
      });
    }
  }
  return results;
}
