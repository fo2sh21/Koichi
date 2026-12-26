import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { budgetStatus, openLog, readRun } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import type { CompiledRequest, Provider, StreamEvent } from "../src/providers/types.ts";
import { makeSkillApprovalCheck } from "../src/skills/skill-approval.ts";
import { SkillSet } from "../src/skills/skill-set.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "skill-checks-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSkill(base: string, name: string, description: string, body: string): void {
  const dir = join(base, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n${body}\n`,
    "utf8",
  );
}

function makeSet(state: string, project: string, attended: boolean): SkillSet {
  return new SkillSet({
    projectRoot: project,
    projectTrusted: true,
    stateDir: state,
    attended,
    toolNames: new Set(["read_file", "skill"]),
    isApproved: makeSkillApprovalCheck(state, project),
  });
}

function mockProvider(handler: (req: CompiledRequest, signal: AbortSignal) => AsyncGenerator<StreamEvent>): Provider {
  return {
    id: "mock",
    capabilities: {
      passBack: "none",
      streaming: false,
      streamingToolCalls: false,
    },
    send: handler,
  };
}

function textTurn(text: string, priceUsd = 0.001): AsyncGenerator<StreamEvent> {
  return (async function* () {
    yield { type: "text", delta: text };
    yield { type: "usage", usage: { inputTokens: 10, outputTokens: 5, priceUsd } };
    yield { type: "finish", reason: "stop" };
  })();
}

describe("turn-start skill checks", () => {
  test("unattended runs make zero check calls and warn per held skill", async () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    mkdirSync(project, { recursive: true });
    writeSkill(project, "proj-held", "Held skill", "body");
    const skills = makeSet(state, project, false);
    expect(skills.warnings().some((w) => w.message.includes("proj-held"))).toBe(true);

    const requests: CompiledRequest[] = [];
    const db = openLog(":memory:");
    const reg = defaultCatalog().withSkill(defaultRegistry(), true);
    const res = await runGraph(
      db,
      "r-unattended",
      buildReActGraph({
        id: "r-unattended",
        planEnvelope: { allowedTools: ["skill", "read_file"], maxEffectClass: "read", allowOutsideRoot: false },
      }),
      {
        mode: "plan",
        projectRoot: project,
        stateDir: state,
        attended: false,
        provider: mockProvider((req) => {
          requests.push(req);
          return textTurn("done");
        }),
        registry: reg,
        skills,
      },
    );
    expect(res.status).toBe("succeeded");
    expect(requests.length).toBe(1);
    const checkReqs = readRun(db, "r-unattended").filter((e) => e.kind === "model.request" && e.payload.includes("skill_check"));
    expect(checkReqs.length).toBe(0);
    skills.close();
  });

  test("attended run checks skills with no tools, 24000 limit, logs cost, never enters transcript", async () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    mkdirSync(project, { recursive: true });
    writeSkill(project, "sql-migrations", "Database schema migrations helper", "help with sql");
    writeSkill(project, "db-schema-change", "Database schema migrations guide", "help with db schema");
    const skills = makeSet(state, project, true);

    const checkRequests: CompiledRequest[] = [];
    const db = openLog(":memory:");
    const reg = defaultCatalog().withSkill(defaultRegistry(), true);
    const res = await runGraph(
      db,
      "r-attended",
      buildReActGraph({
        id: "r-attended",
        planEnvelope: { allowedTools: ["skill", "read_file"], maxEffectClass: "read", allowOutsideRoot: false },
      }),
      {
        mode: "plan",
        projectRoot: project,
        stateDir: state,
        attended: true,
        provider: mockProvider((req) => {
          const body = req.body as { tools?: unknown[]; max_tokens?: number; messages?: { role: string; content: string }[] };
          const sys = body.messages?.[0]?.content ?? "";
          if (sys.includes("You check a skill file")) {
            checkRequests.push(req);
            return textTurn('{"findings":[]}', 0.01);
          }
          if (sys.includes("You compare two skill files")) {
            checkRequests.push(req);
            return textTurn('{"relation":"same_job","contradict":false,"why":"both handle db schema migrations"}', 0.02);
          }
          return textTurn("all done", 0.005);
        }),
        registry: reg,
        skills,
      },
    );
    expect(res.status).toBe("succeeded");
    expect(checkRequests.length).toBe(3);
    for (const req of checkRequests) {
      expect(req.toolNames).toEqual([]);
      expect((req.body as { max_tokens?: number }).max_tokens).toBe(24_000);
    }

    const events = readRun(db, "r-attended");
    const checkResponses = events.filter((e) => e.kind === "model.response" && e.payload.includes("skill_check"));
    const pairResponses = events.filter((e) => e.kind === "model.response" && e.payload.includes("skill_pair"));
    expect(checkResponses.length).toBe(2);
    expect(pairResponses.length).toBe(1);
    expect(budgetStatus(db, "r-attended").costUsed).toBeCloseTo(0.045, 5);

    // Never enters transcript
    const transcriptTexts = projectedTranscript(db, "r-attended").map((r) => JSON.stringify(loadTranscriptItem(db, r.blob_ref)));
    expect(transcriptTexts.some((t) => t.includes("You check a skill file") || t.includes('\\"findings\\"') || t.includes("same_job"))).toBe(false);

    // Pair verdict saved and resolved!
    expect(skills.status("sql-migrations")?.state).toBe("pair-conflict");
    expect(skills.status("db-schema-change")?.state).toBe("pair-conflict");
    skills.close();
  });

  test("unchecked is saved on unusable answer, NOT saved on transport/connection error", async () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    mkdirSync(project, { recursive: true });
    writeSkill(project, "proj-bad", "Bad json", "body");
    const skills = makeSet(state, project, true);

    // 1. Transport error: must NOT save unchecked
    const db1 = openLog(":memory:");
    const reg = defaultCatalog().withSkill(defaultRegistry(), true);
    await runGraph(
      db1,
      "r-net-err",
      buildReActGraph({
        id: "r-net-err",
        planEnvelope: { allowedTools: ["skill", "read_file"], maxEffectClass: "read", allowOutsideRoot: false },
      }),
      {
        mode: "plan",
        projectRoot: project,
        stateDir: state,
        attended: true,
        provider: mockProvider((req) => {
          const body = req.body as { messages?: { content: string }[] };
          if ((body.messages?.[0]?.content ?? "").includes("You check a skill file")) {
            return (async function* (): AsyncGenerator<StreamEvent> {
              yield { type: "error", kind: "network", message: "connection reset", fallbackEligible: false, attempts: 1 };
            })();
          }
          return textTurn("done");
        }),
        registry: reg,
        skills,
      },
    );
    expect(skills.checkStore.check(skills.skill("proj-bad")!.hash)).toBeNull();

    // 2. Unusable model text: MUST save unchecked
    const db2 = openLog(":memory:");
    await runGraph(
      db2,
      "r-unusable",
      buildReActGraph({
        id: "r-unusable",
        planEnvelope: { allowedTools: ["skill", "read_file"], maxEffectClass: "read", allowOutsideRoot: false },
      }),
      {
        mode: "plan",
        projectRoot: project,
        stateDir: state,
        attended: true,
        provider: mockProvider((req) => {
          const body = req.body as { messages?: { content: string }[] };
          if ((body.messages?.[0]?.content ?? "").includes("You check a skill file")) {
            return textTurn("not json at all");
          }
          return textTurn("done");
        }),
        registry: reg,
        skills,
      },
    );
    expect(skills.checkStore.check(skills.skill("proj-bad")!.hash)?.outcome).toBe("unchecked");
    skills.close();
  });

  test("auto-tier run checks once when attended is true and never when attended is false", async () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    mkdirSync(project, { recursive: true });
    writeSkill(project, "auto-s", "Auto skill", "body");

    const attendedSkills = makeSet(state, project, true);
    let attendedChecks = 0;
    const db1 = openLog(":memory:");
    const reg = defaultCatalog().withSkill(defaultRegistry(), true);
    const res1 = await runGraph(
      db1,
      "r-auto-att",
      buildReActGraph({
        id: "r-auto-att",
        tier: "auto",
        planEnvelope: { allowedTools: ["skill", "read_file"], maxEffectClass: "read", allowOutsideRoot: false },
      }),
      {
        mode: "build",
        projectRoot: project,
        stateDir: state,
        attended: true,
        provider: mockProvider((req) => {
          const body = req.body as { messages?: { content: string }[] };
          if ((body.messages?.[0]?.content ?? "").includes("You check a skill file")) {
            attendedChecks++;
            return textTurn('{"findings":[]}');
          }
          return textTurn("done");
        }),
        registry: reg,
        skills: attendedSkills,
      },
    );
    expect(res1.status).toBe("succeeded");
    expect(attendedChecks).toBe(1);
    attendedSkills.close();

    const base2 = tempDir();
    const state2 = join(base2, "state");
    const proj2 = join(base2, "project");
    mkdirSync(proj2, { recursive: true });
    writeSkill(proj2, "auto-unatt", "Auto unattended skill", "body");
    const unattSkills = makeSet(state2, proj2, false);
    let unattChecks = 0;
    const db2 = openLog(":memory:");
    const res2 = await runGraph(
      db2,
      "r-auto-unatt",
      buildReActGraph({
        id: "r-auto-unatt",
        tier: "auto",
        planEnvelope: { allowedTools: ["skill", "read_file"], maxEffectClass: "read", allowOutsideRoot: false },
      }),
      {
        mode: "build",
        projectRoot: proj2,
        stateDir: state2,
        attended: false,
        provider: mockProvider((req) => {
          const body = req.body as { messages?: { content: string }[] };
          if ((body.messages?.[0]?.content ?? "").includes("You check a skill file")) {
            unattChecks++;
            return textTurn('{"findings":[]}');
          }
          return textTurn("done");
        }),
        registry: reg,
        skills: unattSkills,
      },
    );
    expect(res2.status).toBe("succeeded");
    expect(unattChecks).toBe(0);
    unattSkills.close();
  });
});
