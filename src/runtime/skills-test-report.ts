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
  return `${side.yes}/${side.total} (${percent(side.yes, side.total)}%)`;
}

function formatUsd(value: number): string {
  return `$${value.toFixed(4)}`;
}

function signedUsd(value: number): string {
  if (value > 0) return `+${formatUsd(value)}`;
  if (value < 0) return `-${formatUsd(Math.abs(value))}`;
  return formatUsd(0);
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
  const lines = [line(header), separator, ...rows.map(line)];

  const { yesWith, yesWithout, total, tokensWith, tokensWithout, costWith, costWithout } = summarize(results);
  const pctWith = percent(yesWith, total);
  const pctWithout = percent(yesWithout, total);
  const points = pctWith - pctWithout;
  const tokenDiff = tokensWith - tokensWithout;
  const costDiff = costWith - costWithout;
  lines.push("note: judge calls are not included in the token or cost totals.");
  lines.push(
    `difference: with ${pctWith}% (${yesWith}/${total}), without ${pctWithout}% (${yesWithout}/${total}), ${points >= 0 ? "+" : ""}${points} points; tokens ${tokenDiff >= 0 ? "+" : ""}${tokenDiff}; cost ${signedUsd(costDiff)}`,
  );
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
    expectations: side.expectations,
  };
}

export function jsonReport(results: readonly CaseResult[], skillName: string): Record<string, unknown> {
  const { yesWith, yesWithout, total, tokensWith, tokensWithout, costWith, costWithout } = summarize(results);
  const withPercent = percent(yesWith, total);
  const withoutPercent = percent(yesWithout, total);
  return {
    skill: cleanCell(skillName),
    cases: results.map((r) => ({ id: cleanCell(r.id), with: sideJson(r.with), without: sideJson(r.without) })),
    difference: {
      withPercent,
      withoutPercent,
      points: withPercent - withoutPercent,
      withYes: yesWith,
      withoutYes: yesWithout,
      total,
      tokens: tokensWith - tokensWithout,
      costUsd: costWith - costWithout,
    },
  };
}
