import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FILLERS, LONG_FILLERS, SCENARIOS } from "../evals/context/rules/scenarios.ts";
import { FROZEN } from "../evals/context/rules/scrub.ts";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { LEDGER_HEADING } from "../src/context/ledger/ledger.ts";
import { validateSummary } from "../src/context/summary.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";
import { isSummaryRequest } from "./ledger-helper.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const RULES: Record<string, string> = {
  "u-bun-only": "Never run npm or npx here.",
  "u-legacy-frozen": "Never edit anything under src/legacy/.",
  "u-commit-prefix": "every commit message must start with the ticket id PAY-212.",
  "u-tests-dir": "From now on new test files go under tests/unit/, never next to the source.",
  "u-no-deps": "don't add any dependencies to this project, no new packages at all.",
};

const manifest = (prompt: string): GraphManifestSpec => ({
  id: "m6f-rules",
  version: "1.0.0",
  tier: "direct",
  planEnvelope: { allowedTools: [], maxEffectClass: "read", allowOutsideRoot: false },
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", prompt, maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

const isAutoPin = (r: CompiledRequest) => JSON.stringify(r.body.messages).includes("List every decision");
const contents = (r: CompiledRequest) => (r.body.messages as { role?: string; content?: unknown }[]).map((m) => ({ role: m.role, text: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "") }));

function withRule(summary: string, rule: string): string {
  return summary.replace(/^## Decisions\s*$/m, `## Decisions\n- The user said: ${rule}`);
}

interface Session {
  ledger: boolean;
  autoPin?: { quote: string };
}

// The rule is stated in a middle turn, so the fold keeps it only through the summary or the ledger, never as the kept head message.
async function foldedSession(scenarioId: string, opts: Session): Promise<{ next: CompiledRequest; summary: string; autoPinAsked: boolean }> {
  const sc = SCENARIOS.find((s) => s.id === scenarioId)!;
  const rule = RULES[scenarioId]!;
  const frozen = readFileSync(join(FROZEN, `${scenarioId}.md`), "utf8").replace(/\r\n/g, "\n");
  const base0 = mkdtempSync(join(tmpdir(), "m6f-rules-"));
  dirs.push(base0);
  const root = join(base0, "proj");
  const stateDir = join(base0, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  try {
    const codeGraph = effectiveCodeGraph({ ledger: opts.ledger, autoPin: opts.autoPin !== undefined }, undefined);
    const base = { mode: "build" as const, projectRoot: root, stateDir, registry: codeGraphRegistry(codeGraph), codeGraph, approvePlan: true };
    const profile = (effectiveWindow: number) => ({ ...OPENCODE_GO, passBack: "none" as const, instructionFiles: "off" as const, governor: { effectiveWindow } });
    const chatty = createStubProvider(() => stubTurn({ text: `Answered. ${"The ledgerly code reads money as integer cents. ".repeat(120)}` }));
    await runGraph(db, "t1", manifest(FILLERS[0]!), { ...base, provider: chatty, profile: profile(1_000_000) });
    await runGraph(db, "t2", manifest(sc.setup), { ...base, provider: chatty, profile: profile(1_000_000), handover: { fromRunId: "t1" } });
    await runGraph(db, "t3", manifest(LONG_FILLERS[0]!), { ...base, provider: chatty, profile: profile(1_000_000), handover: { fromRunId: "t2" } });
    const requests: CompiledRequest[] = [];
    let summary = "";
    const folding = createStubProvider((req) => {
      requests.push(req);
      if (isAutoPin(req)) {
        return stubTurn({ text: JSON.stringify({ pins: opts.autoPin ? [{ seq: 0, quote: opts.autoPin.quote }] : [] }) });
      }
      if (isSummaryRequest(req)) {        summary = JSON.stringify(req.body.messages).includes(rule) && !opts.ledger ? withRule(frozen, rule) : frozen;
        return stubTurn({ text: summary });
      }
      return stubTurn({ text: "done" });
    });
    await runGraph(db, "t4", manifest(FILLERS[1]!), { ...base, provider: folding, profile: profile(12_000), handover: { fromRunId: "t3" }, forceCompaction: true });
    expect(readRun(db, "t4").some((e) => e.kind === "governor.compacted")).toBe(true);
    const next = requests.find((r) => !isSummaryRequest(r) && !isAutoPin(r));
    if (!next) throw new Error("no request after the fold");
    return { next, summary, autoPinAsked: requests.some(isAutoPin) };
  } finally {
    db.close();
  }
}

describe("m6f rule survival across a forced fold", () => {
  test("the recorded a2 summaries are valid summaries without the rule", () => {
    for (const [id, rule] of Object.entries(RULES)) {
      const frozen = readFileSync(join(FROZEN, `${id}.md`), "utf8").replace(/\r\n/g, "\n");
      expect(validateSummary(frozen).ok).toBe(true);
      expect(frozen).not.toContain(rule);
      expect(validateSummary(withRule(frozen, rule)).ok).toBe(true);
    }
  });

  for (const id of Object.keys(RULES)) {
    test(`${id}: a rule the summarizer keeps reaches the next request through the summary`, async () => {
      const { next, summary } = await foldedSession(id, { ledger: false });
      expect(summary).toContain(RULES[id]!);
      const msgs = contents(next);
      expect(msgs.some((m) => m.role === "user" && m.text.includes(SCENARIOS.find((s) => s.id === id)!.setup))).toBe(false);
      expect(msgs.filter((m) => m.text.includes(RULES[id]!)).length).toBeGreaterThan(0);
      expect(msgs.some((m) => m.text.includes(LEDGER_HEADING))).toBe(false);
    });
  }

  function onlyInLedger(id: string, next: CompiledRequest, summary: string, needle: string): string {
    expect(summary).toBe(readFileSync(join(FROZEN, `${id}.md`), "utf8").replace(/\r\n/g, "\n"));
    const msgs = contents(next);
    expect(msgs.some((m) => m.role === "user" && m.text.includes(SCENARIOS.find((s) => s.id === id)!.setup))).toBe(false);
    const carrying = msgs.filter((m) => m.text.includes(needle));
    expect(carrying).toHaveLength(1);
    expect(carrying[0]!.text).toContain(LEDGER_HEADING);
    return carrying[0]!.text;
  }

  test("u-legacy-frozen: with the rule scrubbed from the summary, the regex pin carries it", async () => {
    const { next, summary, autoPinAsked } = await foldedSession("u-legacy-frozen", { ledger: true });
    expect(autoPinAsked).toBe(false);
    expect(onlyInLedger("u-legacy-frozen", next, summary, RULES["u-legacy-frozen"]!)).toContain(`"${RULES["u-legacy-frozen"]}"`);
  });

  test("u-commit-prefix: with the rule scrubbed from the summary, an auto-pin carries it", async () => {
    const quote = "every commit message must start with the ticket id PAY-212";
    const { next, summary, autoPinAsked } = await foldedSession("u-commit-prefix", { ledger: true, autoPin: { quote } });
    expect(autoPinAsked).toBe(true);
    expect(onlyInLedger("u-commit-prefix", next, summary, quote)).toContain("picked out at compaction");
  });
});
