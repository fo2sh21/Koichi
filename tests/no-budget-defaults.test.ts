import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

function allTsFiles(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (e === "node_modules") continue;
    const st = statSync(p);
    if (st.isDirectory()) allTsFiles(p, out);
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

const SRC = join(import.meta.dir, "..", "src");
const FALLBACK_PATTERN =
  /\b(maxSteps|max_steps|maxTokens|max_tokens|maxCostUsd|max_cost_usd|grantSteps|windowMaxSteps|stepsMax|windowStepsMax)\s*(\?\?|\|\|)\s*\d/;
const COLUMN_DEFAULT_PATTERN = /\b(max_steps|max_tokens|max_cost_usd)\b[^\n;]*DEFAULT/i;

describe("no fallback defaults on budget fields", () => {
  test("no numeric fallback or column DEFAULT on budget fields", () => {
    const files = [...allTsFiles(SRC), join(SRC, "core", "schema.sql")];
    const hits: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      for (const [n, line] of text.split("\n").entries()) {
        if (FALLBACK_PATTERN.test(line)) hits.push(`${f}:${n + 1}: ${line.trim()}`);
      }
      if (f.endsWith("schema.sql") || f.endsWith("event-log.ts")) {
        for (const [n, line] of text.split("\n").entries()) {
          if (COLUMN_DEFAULT_PATTERN.test(line)) hits.push(`${f}:${n + 1}: ${line.trim()}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });

  test("the patterns catch the old default line and a DEFAULT column", () => {
    expect(FALLBACK_PATTERN.test("opts.maxSteps ?? 100")).toBe(true);
    expect(COLUMN_DEFAULT_PATTERN.test("max_steps INTEGER NOT NULL DEFAULT 100")).toBe(true);
  });
});
