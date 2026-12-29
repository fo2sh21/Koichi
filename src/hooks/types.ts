import type { OutsideItem, OutsideLayer } from "../outside/item.ts";

export type HookJob = "notify" | "bodyguard" | "janitor" | "auto-approve";
export type NotifyMoment = "settled" | "failed" | "question";
export type JanitorMoment = "edit" | "settled";

export interface HookDefinition {
  readonly item: OutsideItem;
  readonly job: HookJob;
  readonly on: readonly string[];
  readonly tools: readonly string[] | null;
  readonly timeoutMs: number;
}

export interface BrokenHook {
  readonly name: string;
  readonly layer: OutsideLayer;
  readonly definedIn: string;
  readonly error: string;
}

export interface HookConfig {
  readonly hooks: readonly HookDefinition[];
  readonly broken: readonly BrokenHook[];
  readonly warnings: readonly string[];
}

export const HOOK_JOBS: readonly HookJob[] = Object.freeze(["notify", "bodyguard", "janitor", "auto-approve"]);
export const NOTIFY_MOMENTS: readonly NotifyMoment[] = Object.freeze(["settled", "failed", "question"]);
export const JANITOR_MOMENTS: readonly JanitorMoment[] = Object.freeze(["edit", "settled"]);
export const HOOK_DEFAULT_TIMEOUT_MS: Readonly<Record<HookJob, number>> = Object.freeze({
  notify: 10_000,
  bodyguard: 10_000,
  janitor: 30_000,
  "auto-approve": 30_000,
});
export const HOOK_MAX_TIMEOUT_MS = 120_000;
