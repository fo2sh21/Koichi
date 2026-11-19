import type { QuotaBalance, QuotaReading, QuotaSource, QuotaWindow } from "../providers/quota-types.ts";
import { loadCliOperatorConfig } from "./operator-setup.ts";
import { buildQuotaGate, quotaChain } from "./quota-gate.ts";

export type QuotaReader = (source: QuotaSource) => Promise<QuotaReading>;

function formatWindowLine(w: QuotaWindow): string {
  const status = w.limited ? "limited" : `${w.percent}%`;
  const base = `${w.id.padEnd(8)} ${status.padStart(4)}`;
  return w.resetsAt ? `${base}  resets ${w.resetsAt}` : base;
}

function formatBalanceLine(b: QuotaBalance): string {
  const base = `${"balance".padEnd(8)} ${b.amount.toFixed(2)} ${b.currency}`;
  return b.available ? base : `${base}  unavailable`;
}

function formatSourceSection(provider: string, reading: QuotaReading): string[] {
  const lines = [provider];
  if ("error" in reading) {
    lines.push(reading.error.kind);
    return lines;
  }
  for (const w of reading.windows) lines.push(formatWindowLine(w));
  for (const b of reading.balances ?? []) lines.push(formatBalanceLine(b));
  return lines;
}

export async function runQuotaCommand(
  opts: { stateDir: string; projectRoot: string },
  reader: QuotaReader = (source) => source.read(),
): Promise<{ exitCode: number; output: string }> {
  const op = loadCliOperatorConfig(opts.stateDir, opts.projectRoot);
  for (const w of op.warnings) console.error(w);
  const gate = buildQuotaGate(quotaChain(op.fallback), op.providers, op.quota);
  if (!gate) {
    return { exitCode: 1, output: "no quota source configured" };
  }
  const readings = await Promise.all(gate.sources.map((source) => reader(source)));
  const sections = gate.sources.map((source, i) => formatSourceSection(source.provider, readings[i]!).join("\n"));
  const allFailed = readings.every((r) => "error" in r);
  return { exitCode: allFailed ? 1 : 0, output: sections.join("\n") };
}
