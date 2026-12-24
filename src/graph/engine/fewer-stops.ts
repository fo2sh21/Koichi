import type { RunContext } from "./run-context.ts";
import type { GraphExecutorOptions } from "./types.ts";

type SwitchOptions = Pick<GraphExecutorOptions, "smart" | "permissions">;

export function fewerStopsOn(opts: SwitchOptions, tier: string | undefined): boolean {
  return opts.smart === true && opts.permissions?.fewerStops === true && tier !== "auto";
}

/** Smart mode with reviewer.fewerStops: the run settles what it can by itself instead of waiting for a person. */
export function fewerStops(rc: RunContext): boolean {
  return fewerStopsOn(rc.opts, rc.desugared.tier);
}
