import type { CalibrationReport, Probe, ProbeContext, ProbeResult } from "./types.ts";

export async function runProbes(ctx: ProbeContext, probes: readonly Probe[]): Promise<CalibrationReport> {
  const results: Record<string, ProbeResult> = {};
  for (const probe of probes) {
    try {
      results[probe.name] = await probe.run(ctx);
    } catch (err) {
      results[probe.name] = {
        status: "error",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }
  return {
    probedAt: new Date(ctx.nowMs()).toISOString(),
    results,
  };
}
