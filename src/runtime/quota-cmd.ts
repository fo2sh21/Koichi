import type { QuotaBalance, QuotaReading, QuotaSource, QuotaWindow } from "../providers/quota-types.ts";
import { loadCliConfigOrError } from "./cli-config.ts";
import { sanitizeCliText } from "./cli-sanitize.ts";
import { splitSpec } from "./provider-registry.ts";
import { buildQuotaGate, quotaChain } from "./quota-gate.ts";
import { enabledDisplaySources, type DisplayQuotaSource } from "./quota/registry.ts";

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
    lines.push(reading.error.hint ? `${reading.error.kind}  ${reading.error.hint}` : reading.error.kind);
    return lines;
  }
  for (const w of reading.windows) lines.push(formatWindowLine(w));
  for (const b of reading.balances ?? []) lines.push(formatBalanceLine(b));
  return lines;
}

export async function runQuotaCommand(
  opts: {
    stateDir: string;
    projectRoot: string;
    knownTools: ReadonlySet<string>;
    all?: boolean;
    displaySources?: readonly DisplayQuotaSource[];
    emitWarning?: (line: string) => void;
  },
  reader: QuotaReader = (source) => source.read(),
): Promise<{ exitCode: number; output: string }> {
  const loadedConfig = loadCliConfigOrError(opts.stateDir, opts.projectRoot, opts.knownTools);
  if (!loadedConfig.ok) return { exitCode: loadedConfig.exitCode, output: loadedConfig.output };
  const { op } = loadedConfig;
  for (const w of op.warnings) console.error(sanitizeCliText(w));
  const outerEmit = opts.emitWarning;
  const emit = outerEmit === undefined ? undefined : (line: string) => outerEmit(sanitizeCliText(line));
  const primaryId = splitSpec(op.provider ?? "opencode-go").name;
  const gate = buildQuotaGate(quotaChain(op.fallback, primaryId), op.providers, op.quota);
  const sources: QuotaSource[] = [...(gate?.sources ?? [])];
  if (opts.all) {
    const seen = new Set(sources.map((s) => s.provider));
    for (const source of enabledDisplaySources(op.quota, opts.displaySources, emit)) {
      if (seen.has(source.provider)) continue;
      seen.add(source.provider);
      sources.push(source);
    }
  }
  if (sources.length === 0) {
    return { exitCode: 1, output: "no quota source configured" };
  }
  const readings = await Promise.all(sources.map((source) => reader(source)));
  const sections = sources.map((source, i) => formatSourceSection(source.provider, readings[i]!).join("\n"));
  const allFailed = readings.every((r) => "error" in r);
  return { exitCode: allFailed ? 1 : 0, output: sanitizeCliText(sections.join("\n")) };
}
