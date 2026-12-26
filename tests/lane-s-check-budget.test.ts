import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { budgetStatus, openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import type { CompiledRequest, Provider, StreamEvent } from "../src/providers/types.ts";
import * as modelCall from "../src/skills/model-call.ts";
import { makeSkillApprovalCheck } from "../src/skills/skill-approval.ts";
import { SkillSet } from "../src/skills/skill-set.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
function tempDir(prefix = "lane-s-budget-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function writeSkill(base: string, name: string, description: string, body: string): void {
  const dir = join(base, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n${body}\n`, "utf8");
}

function checkRequest(req: CompiledRequest): boolean {
  const messages = (req.body as { messages?: { content?: string }[] }).messages ?? [];
  return (messages[0]?.content ?? "").includes("You check a skill file");
}

function fakeProvider(
  reply: (callIndex: number) => Promise<{ text: string; inputTokens: number; outputTokens: number; priceUsd?: number }>,
  onStart?: () => void,
  onEnd?: () => void,
): Provider {
  let calls = 0;
  return {
    id: "fake",
    capabilities: { passBack: "none", streaming: false, streamingToolCalls: false },
    async *send(req: CompiledRequest): AsyncIterable<StreamEvent> {
      if (!checkRequest(req)) {
        yield { type: "text", delta: "done" };
        yield { type: "usage", usage: { inputTokens: 10, outputTokens: 5, priceUsd: 0.0001 } };
        yield { type: "finish", reason: "stop" };
        return;
      }
      const index = calls++;
      onStart?.();
      const out = await reply(index);
      yield { type: "text", delta: out.text };
      yield {
        type: "usage",
        usage: {
          inputTokens: out.inputTokens,
          outputTokens: out.outputTokens,
          ...(out.priceUsd !== undefined ? { priceUsd: out.priceUsd } : {}),
        },
      };
      yield { type: "finish", reason: "stop" };
      onEnd?.();
    },
  };
}

async function runSixChecks(opts: {
  maxCostUsd?: number;
  maxTokens?: number;
  reply: (callIndex: number) => Promise<{ text: string; inputTokens: number; outputTokens: number; priceUsd?: number }>;
}) {
  const base = tempDir();
  const state = join(base, "state");
  const project = join(base, "project");
  mkdirSync(state, { recursive: true });
  mkdirSync(project, { recursive: true });
  for (let i = 0; i < 6; i++) writeSkill(project, `skill-${i}`, `Helper ${i}`, `Safe body ${i}`);
  const skills = new SkillSet({
    projectRoot: project,
    projectTrusted: true,
    stateDir: state,
    attended: true,
    toolNames: new Set(["read_file", "skill"]),
    isApproved: makeSkillApprovalCheck(state, project),
  });
  let checkCalls = 0;
  let active = 0;
  let maxActive = 0;
  const provider = fakeProvider(
    (index) => {
      checkCalls++;
      return opts.reply(index);
    },
    () => {
      active++;
      maxActive = Math.max(maxActive, active);
    },
    () => {
      active--;
    },
  );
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
  const outcomes = skills.all().map((skill) => skills.checkStore.check(skill.hash)?.outcome ?? null);
  skills.close();
  db.close();
  return { res, checkCalls, maxActive, budget, outcomes };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("lane S: parallel skill checks reserve the shared budget", () => {
  test("an actual call cost above the fixed guess limits the burst to the cap plus one call", async () => {
    const out = await runSixChecks({
      maxCostUsd: 1,
      reply: async () => {
        await sleep(25);
        return { text: '{"findings":[]}', inputTokens: 1000, outputTokens: 5000, priceUsd: 0.25 };
      },
    });
    expect(out.checkCalls).toBeGreaterThan(0);
    expect(out.checkCalls).toBeLessThan(6);
    expect(out.budget.costUsed).toBeLessThanOrEqual(1 + 0.25 + 1e-9);
  });

  test("a fallback call is reserved before the primary starts and stays within one call", async () => {
    const out = await runSixChecks({
      maxCostUsd: 0.9,
      reply: async () => {
        await sleep(25);
        return { text: "NOT JSON AT ALL", inputTokens: 1000, outputTokens: 5000, priceUsd: 0.2 };
      },
    });
    expect(out.checkCalls).toBeGreaterThan(0);
    expect(out.budget.costUsed).toBeLessThanOrEqual(0.9 + 0.2 + 1e-9);
  });

  test("tokens count a possible fallback call and stay within one call over the cap", async () => {
    const out = await runSixChecks({
      maxTokens: 160_000,
      reply: async () => {
        await sleep(25);
        return { text: "BAD", inputTokens: 1000, outputTokens: 20000 };
      },
    });
    expect(out.checkCalls).toBeGreaterThan(0);
    expect(out.budget.tokensUsed).toBeLessThanOrEqual(160_000 + 21_000);
  });

  test("waiting for a turn does not use up a check's own time limit", async () => {
    const timer = spyOn(modelCall, "askWithin");
    let started = 0;
    let startedWhileBusy = 0;
    let busy = false;
    timer.mockImplementation(async (ask, system, user, maxOutputTokens, options) => {
      started++;
      if (busy) startedWhileBusy++;
      busy = true;
      try {
        return await ask({ system, user, maxOutputTokens, ...(options.signal ? { signal: options.signal } : {}) });
      } finally {
        busy = false;
      }
    });
    try {
      const out = await runSixChecks({
        maxCostUsd: 0.3,
        reply: async () => {
          await sleep(20);
          return { text: '{"findings":[]}', inputTokens: 1000, outputTokens: 5000, priceUsd: 0.14 };
        },
      });
      expect(out.checkCalls).toBeGreaterThan(1);
      expect(started).toBeGreaterThan(1);
      expect(startedWhileBusy).toBe(0);
    } finally {
      timer.mockRestore();
    }
  });

  test("plenty of budget still runs six checks at once and saves clean results", async () => {
    const out = await runSixChecks({
      maxCostUsd: 5,
      reply: async () => {
        await sleep(30);
        return { text: '{"findings":[]}', inputTokens: 1000, outputTokens: 5000, priceUsd: 0.02 };
      },
    });
    expect(out.checkCalls).toBe(6);
    expect(out.maxActive).toBe(6);
    expect(out.res.status).toBe("succeeded");
    expect(out.outcomes.every((outcome) => outcome === "clean")).toBe(true);
  });
});
