import { NotApprovedError, OutsideRunError, type OutsideLauncher } from "../outside/launch.ts";
import { OutsideItemError } from "../outside/item.ts";
import type { HookSet, HookUse } from "./set.ts";
import { cleanReason, saveHookOutput } from "./output.ts";

export const GUARD_INPUT_MAX_BYTES = 1024 * 1024;

export interface GuardCall {
  readonly sessionId: string;
  readonly projectRoot: string;
  readonly mode: string;
  readonly tool: string;
  readonly args: unknown;
  readonly path?: string | null;
}

export interface GuardOptions {
  readonly stateDir: string;
  readonly signal?: AbortSignal;
}

export interface GuardRan {
  readonly name: string;
  readonly hash: string;
}

export type GuardVerdict =
  | { readonly allow: true; readonly ran: readonly GuardRan[] }
  | {
      readonly allow: false;
      readonly hook: string;
      readonly hash: string | null;
      readonly kind: "refused";
      readonly reason: string;
      readonly detail: string;
      readonly outputFile?: string;
    }
  | {
      readonly allow: false;
      readonly hook: string;
      readonly hash: string | null;
      readonly kind: "broken" | "changed";
      readonly detail: string;
      readonly outputFile?: string;
    };

interface RunContext {
  readonly stateDir: string;
  readonly sessionId: string;
  readonly projectRoot: string;
}

function abortError(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  const err = new Error("aborted");
  err.name = "AbortError";
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

function skipString(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "\"") return i + 1;
    i++;
  }
  return -1;
}

function skipValue(text: string, start: number): number {
  let i = start;
  let depth = 0;
  let saw = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\"") {
      const end = skipString(text, i);
      if (end < 0) return -1;
      i = end;
      saw = true;
      if (depth === 0) return i;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth++;
      saw = true;
      i++;
      continue;
    }
    if (ch === "}" || ch === "]") {
      if (depth === 0) return saw ? i : -1;
      depth--;
      i++;
      if (depth === 0) return i;
      continue;
    }
    if (depth === 0) {
      if (ch === ",") return saw ? i : -1;
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        if (saw) return i;
        i++;
        continue;
      }
      saw = true;
      i++;
      continue;
    }
    i++;
  }
  return depth === 0 && saw ? i : -1;
}

function topLevelKeys(text: string): string[] | null {
  let i = 0;
  const ws = (): void => {
    while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
  };
  ws();
  if (text[i] !== "{") return null;
  i++;
  ws();
  const keys: string[] = [];
  const seen = new Set<string>();
  if (text[i] === "}") {
    i++;
    ws();
    return i === text.length ? keys : null;
  }
  for (;;) {
    ws();
    if (text[i] !== "\"") return null;
    const end = skipString(text, i);
    if (end < 0) return null;
    let key: unknown;
    try {
      key = JSON.parse(text.slice(i, end));
    } catch {
      return null;
    }
    if (typeof key !== "string" || seen.has(key)) return null;
    seen.add(key);
    keys.push(key);
    i = end;
    ws();
    if (text[i] !== ":") return null;
    i++;
    ws();
    const after = skipValue(text, i);
    if (after < 0) return null;
    i = after;
    ws();
    if (text[i] === ",") {
      i++;
      continue;
    }
    if (text[i] === "}") {
      i++;
      break;
    }
    return null;
  }
  ws();
  return i === text.length ? keys : null;
}

type Answer = { readonly decision: "allow" } | { readonly decision: "refuse"; readonly reason: string };

function parseAnswer(stdout: string): Answer | null {
  const text = stdout.trim();
  if (text.length === 0) return null;
  const keys = topLevelKeys(text);
  if (keys === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (rec["decision"] === "allow") {
    return keys.length === 1 && keys[0] === "decision" ? { decision: "allow" } : null;
  }
  if (rec["decision"] === "refuse") {
    if (keys.length !== 2 || !keys.includes("reason")) return null;
    if (typeof rec["reason"] !== "string") return null;
    return { decision: "refuse", reason: rec["reason"] };
  }
  return null;
}

function inputFor(call: GuardCall): string {
  return JSON.stringify({
    event: "before-tool",
    session: call.sessionId,
    project: call.projectRoot,
    mode: call.mode,
    tool: call.tool,
    args: call.args === undefined ? null : call.args,
    path: call.path ?? null,
  });
}

function refusal(
  hook: string,
  hash: string | null,
  kind: "refused" | "broken" | "changed",
  detail: string,
  extra: { reason?: string; outputFile?: string } = {},
): GuardVerdict {
  if (kind === "refused") {
    return { allow: false, hook, hash, kind, reason: extra.reason ?? "", detail, ...(extra.outputFile ? { outputFile: extra.outputFile } : {}) };
  }
  return { allow: false, hook, hash, kind, detail, ...(extra.outputFile ? { outputFile: extra.outputFile } : {}) };
}

function saveOutput(ctx: RunContext, name: string, text: string): string | undefined {
  if (text.length === 0) return undefined;
  return saveHookOutput(ctx.stateDir, "bodyguard", name, text) ?? undefined;
}

function detailForFailure(name: string, e: unknown, signal?: AbortSignal): { kind: "broken" | "changed"; detail: string; output: string } {
  if (e instanceof OutsideRunError) {
    const output = [e.stdout, e.stderrTail].filter((part) => part.length > 0).join("\n");
    if (e.message.includes("approval was removed") || e.message.includes("it changed since it was approved") || e.message.includes("shutting down")) {
      const why = e.message.includes("approval was removed")
        ? "its approval was removed"
        : e.message.includes("it changed since it was approved")
          ? "it changed since it was approved"
          : "Koichi is shutting down";
      return { kind: "changed", detail: `The guard ${name} stopped because ${why}, so this tool call was refused.`, output };
    }
    if (e.cause === "timeout") {
      return { kind: "broken", detail: `The guard ${name} did not answer in time, so this tool call was refused.`, output };
    }
    if (e.cause === "output") {
      return { kind: "broken", detail: `The guard ${name} wrote too much, so this tool call was refused.`, output };
    }
    if (e.cause === "exit") {
      return { kind: "broken", detail: `The guard ${name} failed (${cleanReason(e.message)}), so this tool call was refused.`, output };
    }
    if (e.cause === "cancelled") {
      return { kind: "broken", detail: `The guard ${name} was stopped (${cleanReason(e.message)}), so this tool call was refused.`, output };
    }
    return { kind: "broken", detail: `The guard ${name} could not be started (${cleanReason(e.message)}), so this tool call was refused.`, output };
  }
  if (e instanceof NotApprovedError) {
    return { kind: "changed", detail: `The guard ${name} changed since it was approved, so this tool call was refused.`, output: "" };
  }
  if (e instanceof OutsideItemError) {
    return { kind: "broken", detail: `The guard ${name} could not run (${cleanReason(e.message)}), so this tool call was refused.`, output: "" };
  }
  const message = e instanceof Error ? e.message : String(e);
  return { kind: "broken", detail: `The guard ${name} could not run (${cleanReason(message)}), so this tool call was refused.`, output: "" };
}

function pickFirstChanged(uses: readonly HookUse[]): Extract<HookUse, { state: "changed" }> | null {
  for (const use of uses) if (use.state === "changed") return use;
  return null;
}

export async function askGuards(
  set: HookSet,
  launcher: OutsideLauncher,
  call: GuardCall,
  opts: GuardOptions,
): Promise<GuardVerdict> {
  throwIfAborted(opts.signal);
  let uses: readonly HookUse[];
  try {
    uses = set.look("bodyguard", { tool: call.tool });
  } catch (e) {
    if (opts.signal?.aborted) throw abortError(opts.signal);
    const message = e instanceof Error ? e.message : String(e);
    return refusal(
      "bodyguard hooks",
      null,
      "broken",
      `The bodyguard hooks could not be checked (${cleanReason(message)}), so this tool call was refused.`,
    );
  }
  const changed = pickFirstChanged(uses);
  if (changed) {
    return refusal(
      changed.name,
      null,
      "changed",
      `The guard ${changed.name} changed or is broken (${cleanReason(changed.why)}), so this tool call was refused.`,
    );
  }
  const approved = uses.filter((use): use is Extract<HookUse, { state: "approved" }> => use.state === "approved");
  if (approved.length === 0) return { allow: true, ran: [] };

  let input: string;
  try {
    input = inputFor(call);
  } catch (e) {
    const first = approved[0]!;
    const message = e instanceof Error ? e.message : String(e);
    return refusal(first.hook.item.name, null, "broken", `The tool call could not be checked by ${first.hook.item.name} (${cleanReason(message)}), so it was refused.`);
  }
  if (Buffer.byteLength(input, "utf8") > GUARD_INPUT_MAX_BYTES) {
    const first = approved[0]!;
    return refusal(first.hook.item.name, null, "broken", `The tool call is too large for the guard ${first.hook.item.name} to check, so it was refused.`);
  }

  const ctx: RunContext = { stateDir: opts.stateDir, sessionId: call.sessionId, projectRoot: call.projectRoot };
  const ran: GuardRan[] = [];
  for (const use of approved) {
    const name = use.hook.item.name;
    if (use.hook.job !== "bodyguard") continue;
    throwIfAborted(opts.signal);
    try {
      const result = await launcher.run(use.hook.item, {
        sessionId: call.sessionId,
        projectRoot: call.projectRoot,
        limitMs: use.hook.timeoutMs,
        ...(opts.signal ? { signal: opts.signal } : {}),
        input,
      });
      if (opts.signal?.aborted) throw abortError(opts.signal);
      if (result.hash !== use.hash) {
        return refusal(
          name,
          null,
          "changed",
          `The guard ${name} changed while it was being started, so this tool call was refused.`,
        );
      }
      const answer = parseAnswer(result.stdout);
      if (answer === null) {
        const outputFile = saveOutput(ctx, name, result.stdout);
        return refusal(
          name,
          use.hash,
          "broken",
          `The guard ${name} did not give a valid answer, so this tool call was refused.`,
          outputFile ? { outputFile } : {},
        );
      }
      if (answer.decision === "refuse") {
        const reason = cleanReason(answer.reason);
        const outputFile = saveOutput(ctx, name, result.stdout);
        const detail = reason.length > 0
          ? `The guard ${name} refused this tool call: ${reason}`
          : `The guard ${name} refused this tool call.`;
        return refusal(name, use.hash, "refused", detail, { reason, ...(outputFile ? { outputFile } : {}) });
      }
      ran.push({ name, hash: use.hash });
    } catch (e) {
      if (opts.signal?.aborted) throw abortError(opts.signal);
      const failure = detailForFailure(name, e, opts.signal);
      const outputFile = saveOutput(ctx, name, failure.output);
      const result = refusal(name, failure.kind === "broken" ? use.hash : null, failure.kind, failure.detail, outputFile ? { outputFile } : {});
      return result;
    }
  }
  return { allow: true, ran };
}
