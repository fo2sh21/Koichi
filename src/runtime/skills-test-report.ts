import { scrubSecretValuesOnlyWithFlag } from "../core/scrub.ts";
import { sanitizeText } from "../core/text-sanitize.ts";
import { plainLine } from "../outside/card.ts";
import type { JudgeVerdict } from "../skills/test-judge.ts";

export interface ExpectationResult {
  expectation: string;
  verdict: JudgeVerdict;
  quote: string;
}

export interface SideResult {
  ok: boolean;
  error?: string;
  tokens: number;
  costUsd: number;
  yes: number;
  total: number;
  expectations: ExpectationResult[];
}

export interface CaseResult {
  id: string;
  with: SideResult;
  without: SideResult;
}

export function cleanCell(text: string): string {
  return plainLine(scrubSecretValuesOnlyWithFlag(sanitizeText(text)).out);
}

function percent(yes: number, total: number): number {
  return total === 0 ? 0 : Math.round((yes / total) * 100);
}

function scoreCell(side: SideResult): string {
  return side.ok ? `${side.yes}/${side.total} (${percent(side.yes, side.total)}%)` : "failed";
}

function formatUsd(value: number): string {
  return `$${value.toFixed(4)}`;
}

function signedUsd(value: number): string {
  if (value > 0) return `+${formatUsd(value)}`;
  if (value < 0) return `-${formatUsd(Math.abs(value))}`;
  return formatUsd(0);
}

function signedInt(value: number): string {
  return `${value >= 0 ? "+" : ""}${value}`;
}

function summarize(results: readonly CaseResult[]) {
  const t = { yesWith: 0, yesWithout: 0, total: 0, tokensWith: 0, tokensWithout: 0, costWith: 0, costWithout: 0 };
  for (const r of results) {
    t.yesWith += r.with.yes;
    t.yesWithout += r.without.yes;
    t.total += r.with.total;
    t.tokensWith += r.with.tokens;
    t.tokensWithout += r.without.tokens;
    t.costWith += r.with.costUsd;
    t.costWithout += r.without.costUsd;
  }
  return t;
}

export function failedRunCount(results: readonly CaseResult[]): number {
  let n = 0;
  for (const r of results) {
    if (!r.with.ok) n++;
    if (!r.without.ok) n++;
  }
  return n;
}

function badSides(result: CaseResult): { side: "with" | "without"; run: SideResult }[] {
  const bad: { side: "with" | "without"; run: SideResult }[] = [];
  if (!result.with.ok) bad.push({ side: "with", run: result.with });
  if (!result.without.ok) bad.push({ side: "without", run: result.without });
  return bad;
}

function failedLines(results: readonly CaseResult[]): string[] {
  const lines: string[] = [];
  for (const result of results) {
    for (const { side, run } of badSides(result)) {
      const reason = cleanCell(run.error ?? "agent run failed");
      lines.push(`failed: case ${cleanCell(result.id)} (${side}): ${reason}`);
    }
  }
  return lines;
}

function padCell(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - text.length));
}

export function renderTable(results: readonly CaseResult[]): string {
  const header = ["case", "with", "without", "tokens (with / without)", "cost (with / without)"];
  const rows = results.map((r) => [
    cleanCell(r.id),
    scoreCell(r.with),
    scoreCell(r.without),
    `${r.with.tokens} / ${r.without.tokens}`,
    `${formatUsd(r.with.costUsd)} / ${formatUsd(r.without.costUsd)}`,
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]): string => cells.map((c, i) => padCell(c, widths[i]!)).join(" | ").trimEnd();
  const separator = widths.map((w) => "-".repeat(w)).join("-+-");
  const lines = [line(header), separator, ...rows.map(line), ...failedLines(results)];

  const all = summarize(results);
  const good = results.filter((r) => r.with.ok && r.without.ok);
  const scored = summarize(good);
  const failed = failedRunCount(results);
  const suffix = failed > 0 ? ` (${failed} runs failed)` : "";
  const tokenDiff = all.tokensWith - all.tokensWithout;
  const costDiff = all.costWith - all.costWithout;
  lines.push("note: judge calls are not included in the token or cost totals.");
  if (good.length === 0) {
    lines.push(`difference: no score to compare; tokens ${signedInt(tokenDiff)}; cost ${signedUsd(costDiff)}${suffix}`);
  } else {
    const pctWith = percent(scored.yesWith, scored.total);
    const pctWithout = percent(scored.yesWithout, scored.total);
    const points = pctWith - pctWithout;
    lines.push(
      `difference: with ${pctWith}% (${scored.yesWith}/${scored.total}), without ${pctWithout}% (${scored.yesWithout}/${scored.total}), ${signedInt(points)} points; tokens ${signedInt(tokenDiff)}; cost ${signedUsd(costDiff)}${suffix}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function sideJson(side: SideResult): Record<string, unknown> {
  return {
    ok: side.ok,
    ...(side.error !== undefined ? { error: side.error } : {}),
    yes: side.yes,
    total: side.total,
    percent: percent(side.yes, side.total),
    tokens: side.tokens,
    costUsd: side.costUsd,
    ...(side.ok ? { expectations: side.expectations } : {}),
  };
}

export function jsonReport(results: readonly CaseResult[], skillName: string): Record<string, unknown> {
  const all = summarize(results);
  const scored = summarize(results.filter((r) => r.with.ok && r.without.ok));
  const withPercent = percent(scored.yesWith, scored.total);
  const withoutPercent = percent(scored.yesWithout, scored.total);
  return {
    skill: cleanCell(skillName),
    failedRuns: failedRunCount(results),
    cases: results.map((r) => ({ id: cleanCell(r.id), with: sideJson(r.with), without: sideJson(r.without) })),
    difference: {
      withPercent,
      withoutPercent,
      points: withPercent - withoutPercent,
      withYes: scored.yesWith,
      withoutYes: scored.yesWithout,
      total: scored.total,
      tokens: all.tokensWith - all.tokensWithout,
      costUsd: all.costWith - all.costWithout,
    },
  };
}
