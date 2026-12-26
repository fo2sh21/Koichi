import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { budgetStatus } from "../src/core/event-log.ts";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import type { CompiledRequest, Provider, StreamEvent } from "../src/providers/types.ts";
import { makeSkillApprovalCheck } from "../src/skills/skill-approval.ts";
import { SkillSet } from "../src/skills/skill-set.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lane-p-budget-"));
  roots.push(dir);
  return dir;
}

function writeSkill(base: string, name: string, description: string, body: string): void {
  const dir = join(base, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n${body}\n`, "utf8");
}

function makeSet(state: string, project: string): SkillSet {
  return new SkillSet({
    projectRoot: project,
    projectTrusted: true,
    stateDir: state,
    attended: true,
    toolNames: new Set(["read_file", "skill"]),
    isApproved: makeSkillApprovalCheck(state, project),
  });
}

function isCheckRequest(req: CompiledRequest): boolean {
  const messages = (req.body as { messages?: { content?: string }[] }).messages ?? [];
  return (messages[0]?.content ?? "").includes("You check a skill file");
}

function delayedTurn(text: string, priceUsd: number, delayMs: number, onStart?: () => void, onEnd?: () => void): () => AsyncGenerator<StreamEvent> {
  return async function* () {
    onStart?.();
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    yield { type: "text", delta: text };
    yield { type: "usage", usage: { inputTokens: 100, outputTokens: 50, priceUsd } };
    yield { type: "finish", reason: "stop" };
    onEnd?.();
  };
}

async function runWithSixSkills(opts: {
  maxCostUsd?: number;
  maxTokens?: number;
  priceUsd: number;
  checkDelayMs: number;
}) {
  const base = tempDir();
  const state = join(base, "state");
  const project = join(base, "project");
  mkdirSync(state, { recursive: true });
  mkdirSync(project, { recursive: true });
  for (let i = 0; i < 6; i++) writeSkill(project, `skill-${i}`, `Helper ${i}`, `Safe body ${i}`);
  const skills = makeSet(state, project);
  let checkCalls = 0;
  let active = 0;
  let maxActive = 0;
  const provider: Provider = {
    id: "mock",
    capabilities: { passBack: "none", streaming: false, streamingToolCalls: false },
    send: (req) => {
      if (isCheckRequest(req)) {
        checkCalls++;
        return delayedTurn(
          '{"findings":[]}',
          opts.priceUsd,
          opts.checkDelayMs,
          () => {
            active++;
            maxActive = Math.max(maxActive, active);
          },
          () => {
            active--;
          },
        )();
      }
      return (async function* () {
        yield { type: "text", delta: "done" };
        yield { type: "usage", usage: { inputTokens: 10, outputTokens: 5, priceUsd: 0.001 } };
        yield { type: "finish", reason: "stop" };
      })();
    },
  };
  const db = openLog(":memory:");
  const reg = defaultCatalog().withSkill(defaultRegistry(), true);
  const res = await runGraph(
    db,
    "r-budget",
    buildReActGraph({
      id: "r-budget",
      planEnvelope: { allowedTools: ["skill", "read_file"], maxEffectClass: "read", allowOutsideRoot: false },
    }),
    {
      mode: "plan",
      projectRoot: project,
      stateDir: state,
      attended: true,
      ...(opts.maxCostUsd !== undefined ? { maxCostUsd: opts.maxCostUsd } : {}),
      ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
      provider,
      registry: reg,
      skills,
    },
  );
  const budget = budgetStatus(db, "r-budget");
  const records = skills.all().map((s) => skills.checkStore.check(s.hash));
  const states = skills.all().map((s) => skills.status(s.name)?.state);
  skills.close();
  db.close();
  return { res, checkCalls, maxActive, budget, records, states };
}

describe("skill check pool respects run budgets", () => {
  test("a small money cap runs at most one check and overshoots by no more than one call", async () => {
    const out = await runWithSixSkills({ maxCostUsd: 0.01, priceUsd: 0.02, checkDelayMs: 20 });
    expect(out.checkCalls).toBeLessThanOrEqual(1);
    expect(out.budget.costUsed).toBeLessThanOrEqual(0.01 + 0.02 + 1e-9);
    for (const rec of out.records) expect(rec?.outcome).not.toBe("clean");
    for (const state of out.states) expect(state).not.toBe("on");
  });

  test("a generous money cap still runs six checks at a time", async () => {
    const out = await runWithSixSkills({ maxCostUsd: 5, priceUsd: 0.02, checkDelayMs: 20 });
    expect(out.checkCalls).toBe(6);
    expect(out.maxActive).toBe(6);
    expect(out.records.every((r) => r?.outcome === "clean")).toBe(true);
  });

  test("no money cap runs six checks at a time", async () => {
    const out = await runWithSixSkills({ priceUsd: 0.02, checkDelayMs: 20 });
    expect(out.checkCalls).toBe(6);
    expect(out.maxActive).toBe(6);
  });

  test("a small token cap runs at most one check and overshoots by no more than one call", async () => {
    const out = await runWithSixSkills({ maxTokens: 100, priceUsd: 0.02, checkDelayMs: 10 });
    expect(out.checkCalls).toBeLessThanOrEqual(1);
    expect(out.budget.tokensUsed).toBeLessThanOrEqual(100 + 150);
    for (const rec of out.records) expect(rec?.outcome).not.toBe("clean");
  });

  test("a generous token cap still runs six checks at a time", async () => {
    const out = await runWithSixSkills({ maxTokens: 1_000_000, priceUsd: 0.02, checkDelayMs: 20 });
    expect(out.checkCalls).toBe(6);
    expect(out.maxActive).toBe(6);
  });
});
