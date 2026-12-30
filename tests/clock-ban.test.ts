import { describe, test, expect } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveBaseUrlEnv } from "../src/providers/profiles.ts";

// Kernel graph code must not read the wall clock or entropy directly; recorded values go through src/core/clock.ts.
const BANNED = /\bDate\.now\s*\(|\bMath\.random\s*\(|\brandomBytes\b|\brandomUUID\b|\bnew\s+Date\s*\(|\bperformance\.now\s*\(|\bBun\.nanoseconds\s*\(|\bgetRandomValues\s*\(/;

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsFiles(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : [],
  );
}

describe("wall-clock/RNG ban", () => {
  test("no raw clock or entropy calls under src/graph/", () => {
    const offenders: string[] = [];
    for (const file of tsFiles(join(import.meta.dir, "..", "src", "graph"))) {
      stripComments(readFileSync(file, "utf8"))
        .split("\n")
        .forEach((line, i) => {
          if (BANNED.test(line)) offenders.push(`${file}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(offenders).toEqual([]);
  });

  test("node-side graph modules never import the kernel clock (they use rt.now()/rt.random())", () => {
    // Only the executor may record time/entropy (into node.entered) or use operational time (watchdog).
    const nodeSide = ["nodes.ts", "runtime.ts", "verifier.ts", "verifier-effects.ts", "verifier-integrity.ts", "desugar.ts", "desugar-version.ts", "manifest-schema.ts", "gate.ts"];
    for (const file of nodeSide) {
      const src = readFileSync(join(import.meta.dir, "..", "src", "graph", file), "utf8");
      expect(`${file}: ${/core\/clock(\.ts)?["']/.test(src)}`).toBe(`${file}: false`);
    }
    // New files under src/graph/ must be classified here before they can import the clock.
    const kernelSide = ["executor.ts", "engine/mcp-card.ts", "engine/mcp-check.ts", "engine/mcp-gate.ts", "engine/mcp-lost.ts", "engine/mcp-registry.ts", "engine/mcp-rewrite.ts", "engine/types.ts", "engine/entry-registry.ts", "engine/log-retry.ts", "engine/run-context.ts", "engine/outcomes.ts", "engine/guards.ts", "engine/quota-check.ts", "engine/ask-user.ts", "engine/dispatch.ts", "engine/dispatch-seam.ts", "engine/ledger-gate.ts", "engine/batch.ts", "engine/batch-plan.ts", "engine/batch-prefetch.ts", "engine/model-turn.ts", "engine/provider-turn.ts", "engine/tool-call-ids.ts", "engine/compact-run.ts", "engine/break-point-check.ts", "engine/governor-check.ts", "engine/govern-turn.ts", "engine/interpreter.ts", "engine/resume.ts", "engine/resume-grants.ts", "engine/observations.ts", "engine/dispatch-pending.ts", "engine/dispatch-review.ts", "engine/dispatch-verdict.ts", "engine/dispatch-lease.ts", "engine/dispatch-commit.ts", "engine/dispatch-hold.ts", "engine/event-output-cap.ts", "engine/dispatch-policy.ts", "engine/dispatch-repeat.ts", "engine/duplicate-read-note.ts", "engine/model-written.ts", "engine/background-cleanup.ts", "engine/read-set-scope.ts", "engine/tail.ts", "engine/dispatch-todo.ts", "engine/dispatch-toolset.ts", "engine/toolset-swap.ts", "engine/mangled-calls.ts", "engine/open-todo-nudge.ts", "engine/outside-open-ask.ts", "engine/no-change.ts", "engine/tool-result.ts", "engine/code-graph-hooks.ts", "engine/repo-map-entries.ts", "engine/budgeted-send.ts", "engine/skill-checks.ts", "engine/skill-entries.ts", "engine/skill-hint.ts", "engine/skill-reopen.ts", "engine/guide-check.ts", "engine/ledger-entries.ts", "engine/ledger-hooks.ts", "engine/ledger-relevance.ts", "engine/prompt-parts.ts", "engine/undelivered-input.ts", "engine/fewer-stops.ts", "engine/lease-wait.ts", "engine/resume-unasked.ts", "engine/second-chance.ts", "engine/failure-warning.ts", "engine/hook-answer-command-data.ts", "engine/hook-answer-command-rules.ts", "engine/hook-answer-command-tool-data.ts", "engine/hook-answer-command.ts", "engine/hook-answer.ts", "engine/hook-ask.ts", "engine/hook-guard.ts", "engine/hook-janitor-record.ts", "engine/hook-janitor.ts"];
    const known = new Set([...nodeSide, ...kernelSide]);
    const graphDir = join(import.meta.dir, "..", "src", "graph");
    const rel = (f: string) => f.slice(graphDir.length + 1).split(/[\\/]/).join("/");
    expect(tsFiles(graphDir).map(rel).filter((f) => !known.has(f))).toEqual([]);
  });

  test("the pattern catches each banned form", () => {
    for (const s of ["Date.now()", "Math.random()", "randomBytes(4)", "crypto.randomUUID()", "new Date()", "performance.now()", "Bun.nanoseconds()", "crypto.getRandomValues(a)"]) {
      expect(BANNED.test(stripComments(s))).toBe(true);
    }
    expect(BANNED.test(stripComments("// Date.now() in a comment"))).toBe(false);
  });
});

describe("OpenCode GO base URL env", () => {
  test("canonical name wins over the deprecated alias", () => {
    expect(resolveBaseUrlEnv({ OPENCODE_GO_BASE_URL: "https://a", OPENCODE_GO_API_BASE: "https://b" })).toBe("https://a");
  });
  test("deprecated alias is honored when canonical is unset", () => {
    expect(resolveBaseUrlEnv({ OPENCODE_GO_API_BASE: "https://b" })).toBe("https://b");
  });
  test("neither set yields undefined", () => {
    expect(resolveBaseUrlEnv({})).toBeUndefined();
  });
});
