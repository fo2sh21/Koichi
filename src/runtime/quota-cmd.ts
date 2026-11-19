import type { QuotaGate, QuotaReading, QuotaWindow } from "../providers/quota-types.ts";
import { loadCliOperatorConfig } from "./operator-setup.ts";
import { buildQuotaGate, resolveProviderApiKey } from "./quota-gate.ts";

export type QuotaReader = (gate: QuotaGate) => Promise<QuotaReading>;

function formatWindowLine(w: QuotaWindow): string {
  const status = w.limited ? "limited" : `${w.percent}%`;
  const base = `${w.id.padEnd(8)} ${status.padStart(4)}`;
  return w.resetsAt ? `${base}  resets ${w.resetsAt}` : base;
}

export async function runQuotaCommand(
  opts: { stateDir: string; projectRoot: string },
  reader: QuotaReader = (gate) => gate.read(),
): Promise<{ exitCode: number; output: string }> {
  const op = loadCliOperatorConfig(opts.stateDir, opts.projectRoot);
  for (const w of op.warnings) console.error(w);
  const apiKey = resolveProviderApiKey("opencode-go", op.providers);
  const gate = buildQuotaGate("opencode-go", apiKey, op.quota);
  if (!gate) {
    return { exitCode: 1, output: "no quota source configured" };
  }
  const reading = await reader(gate);
  if ("error" in reading) {
    return { exitCode: 1, output: reading.error.kind };
  }
  return { exitCode: 0, output: reading.windows.map(formatWindowLine).join("\n") };
}
