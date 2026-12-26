import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, readRun } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest, Provider, StreamEvent } from "../src/providers/types.ts";
import { makeSkillApprovalCheck } from "../src/skills/skill-approval.ts";
import { skillOpenCounts } from "../src/skills/skill-events.ts";
import { SkillSet } from "../src/skills/skill-set.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { skillListDelivered } from "../src/graph/engine/skill-entries.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "skill-entries-"));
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

function makeSet(state: string, project: string, clean = true): SkillSet {
  const set = new SkillSet({
    projectRoot: project,
    projectTrusted: true,
    stateDir: state,
    attended: true,
    toolNames: new Set(["read_file", "skill"]),
    isApproved: makeSkillApprovalCheck(state, project),
  });
  if (clean) {
    for (const sk of set.all()) {
      set.checkStore.saveCheck({ hash: sk.hash, outcome: "clean", findings: [], model: "m", at: NOW });
    }
    set.refresh();
  }
  return set;
}

function recordingProvider(inner: Provider, seen: CompiledRequest[]): Provider {
  return {
    id: inner.id,
    capabilities: inner.capabilities,
    async *send(req: CompiledRequest, signal: AbortSignal): AsyncGenerator<StreamEvent> {
      seen.push(req);
      yield* inner.send(req, signal);
    },
  };
}

describe("skill delivery entries", () => {
  test("delivers hskill{n}_0 list pair after AGENTS.md with source project_file, not repeated while in transcript", async () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "AGENTS.md"), "Project rule: be concise.\n", "utf8");
    writeSkill(project, "alpha", "Alpha helper", "alpha body");
    const skills = makeSet(state, project);

    const db = openLog(":memory:");
    const reg = defaultCatalog().withSkill(defaultRegistry(), true);
    const seen: CompiledRequest[] = [];
    const provider = recordingProvider(
      createStubProvider([
        stubTurn({ calls: [{ name: "read_file", args: { path: "AGENTS.md" } }] }),
        stubTurn({ text: "done", control: { stopReason: "completed" } }),
      ]),
      seen,
    );
    const res = await runGraph(
      db,
      "r-list",
      buildReActGraph({
        id: "r-list",
        planEnvelope: { allowedTools: ["skill", "read_file"], maxEffectClass: "read", allowOutsideRoot: false },
      }),
      { mode: "plan", projectRoot: project, stateDir: state, provider, registry: reg, skills },
    );
    expect(res.status).toBe("succeeded");

    const rows = projectedTranscript(db, "r-list");
    const hfileIdx = rows.findIndex((r) => r.item_kind === "assistant" && loadTranscriptItem(db, r.blob_ref).kind === "assistant" && (loadTranscriptItem(db, r.blob_ref) as { toolCalls: { id: string }[] }).toolCalls.some((c) => /^hfile\d+_0$/.test(c.id)));
    const hskillIdx = rows.findIndex((r) => r.item_kind === "assistant" && loadTranscriptItem(db, r.blob_ref).kind === "assistant" && (loadTranscriptItem(db, r.blob_ref) as { toolCalls: { id: string }[] }).toolCalls.some((c) => /^hskill\d+_0$/.test(c.id)));
    expect(hfileIdx).toBeGreaterThanOrEqual(0);
    expect(hskillIdx).toBeGreaterThan(hfileIdx);

    const skillResultRow = rows[hskillIdx + 1]!;
    expect(skillResultRow.item_kind).toBe("tool_result");
    expect(skillResultRow.source).toBe("project_file");
    const item = loadTranscriptItem(db, skillResultRow.blob_ref);
    expect(item.kind === "tool_result" && item.content.includes("<untrusted-skills>") && item.content.includes("alpha")).toBe(true);

    // Only one hskill list pair even across 2 model turns
    const hskillCount = rows.filter((r) => {
      if (r.item_kind !== "assistant") return false;
      const it = loadTranscriptItem(db, r.blob_ref);
      return it.kind === "assistant" && it.toolCalls.some((c) => c.name === "skill" && /^hskill\d+_0$/.test(c.id));
    }).length;
    expect(hskillCount).toBe(1);
    expect(skillListDelivered(rows.map((r) => loadTranscriptItem(db, r.blob_ref)))).toBe(true);
    skills.close();
  });

  test("delivers list when instructionFiles is off and delivers nothing when list is empty", async () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    mkdirSync(project, { recursive: true });
    writeSkill(project, "beta", "Beta helper", "beta body");
    const skills = makeSet(state, project);

    const db = openLog(":memory:");
    const reg = defaultCatalog().withSkill(defaultRegistry(), true);
    const res = await runGraph(
      db,
      "r-off-instr",
      buildReActGraph({
        id: "r-off-instr",
        planEnvelope: { allowedTools: ["skill", "read_file"], maxEffectClass: "read", allowOutsideRoot: false },
      }),
      {
        mode: "plan",
        projectRoot: project,
        stateDir: state,
        provider: createStubProvider([stubTurn({ text: "done", control: { stopReason: "completed" } })]),
        registry: reg,
        skills,
        profile: { id: "t", wire: "openai-chat", passBack: "none", instructionFiles: "off" } as never,
      },
    );
    expect(res.status).toBe("succeeded");
    const items = projectedTranscript(db, "r-off-instr").map((r) => loadTranscriptItem(db, r.blob_ref));
    expect(skillListDelivered(items)).toBe(true);
    skills.close();

    // Empty usable list (only held project skill) delivers nothing
    const base2 = tempDir();
    const state2 = join(base2, "state");
    const proj2 = join(base2, "project");
    mkdirSync(proj2, { recursive: true });
    writeSkill(proj2, "held-only", "Held", "body");
    const heldSkills = makeSet(state2, proj2, false);
    const res2 = await runGraph(
      db,
      "r-empty-list",
      buildReActGraph({
        id: "r-empty-list",
        planEnvelope: { allowedTools: ["skill", "read_file"], maxEffectClass: "read", allowOutsideRoot: false },
      }),
      {
        mode: "plan",
        projectRoot: proj2,
        stateDir: state2,
        provider: createStubProvider([stubTurn({ text: "done", control: { stopReason: "completed" } })]),
        registry: reg,
        skills: heldSkills,
      },
    );
    expect(res2.status).toBe("succeeded");
    const items2 = projectedTranscript(db, "r-empty-list").map((r) => loadTranscriptItem(db, r.blob_ref));
    expect(skillListDelivered(items2)).toBe(false);
    heldSkills.close();
  });

  test("user skillCall places body right after user text, keeps user text untouched, and logs skill.opened", async () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    mkdirSync(project, { recursive: true });
    writeSkill(project, "deploy", "Deploy helper", "Run deploy with $ARGUMENTS");
    const skills = makeSet(state, project);

    const db = openLog(":memory:");
    const reg = defaultCatalog().withSkill(defaultRegistry(), true);
    const res = await runGraph(
      db,
      "r-call",
      buildReActGraph({
        id: "r-call",
        prompt: "/deploy staging",
        planEnvelope: { allowedTools: ["skill", "read_file"], maxEffectClass: "read", allowOutsideRoot: false },
      }),
      {
        mode: "plan",
        projectRoot: project,
        stateDir: state,
        provider: createStubProvider([
          stubTurn({ calls: [{ name: "read_file", args: { path: "missing.txt" } }] }),
          stubTurn({ text: "done", control: { stopReason: "completed" } }),
        ]),
        registry: reg,
        skills,
        skillCall: { name: "deploy", args: "staging" },
      },
    );
    expect(res.status).toBe("succeeded");

    const rows = projectedTranscript(db, "r-call");
    expect(rows[0]!.item_kind).toBe("user_text");
    expect(rows[0]!.source).toBe("user");
    const userItem = loadTranscriptItem(db, rows[0]!.blob_ref);
    expect(userItem.kind === "user_text" && userItem.text === "/deploy staging").toBe(true);

    const callItem = loadTranscriptItem(db, rows[1]!.blob_ref);
    expect(callItem.kind === "assistant" && callItem.toolCalls[0]?.name === "skill").toBe(true);
    expect(rows[2]!.source).toBe("project_file");
    const bodyItem = loadTranscriptItem(db, rows[2]!.blob_ref);
    expect(bodyItem.kind === "tool_result" && bodyItem.content.includes("Run deploy with staging")).toBe(true);

    // List pair was NOT suppressed by the user-called skill pair
    expect(skillListDelivered(rows.map((r) => loadTranscriptItem(db, r.blob_ref)))).toBe(true);
    expect(skillOpenCounts(db, "r-call").get("deploy")).toBe(1);
    const opened = readRun(db, "r-call").filter((e) => e.kind === "skill.opened");
    expect(opened.length).toBe(1);
    expect(JSON.parse(opened[0]!.payload).who).toBe("user");
    skills.close();
  });

  test("works under omit-as-run instruction rewrite branch when thinking is present", async () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "AGENTS.md"), "Rule 1.\n", "utf8");
    writeSkill(project, "gamma", "Gamma helper", "gamma body");
    const skills = makeSet(state, project);

    const db = openLog(":memory:");
    const reg = defaultCatalog().withSkill(defaultRegistry(), true);
    const inner = createStubProvider([
      stubTurn({ reasoning: { field: "thinking" as never, text: "thinking..." }, calls: [{ name: "skill", args: { name: "gamma" } }] }),
      stubTurn({ text: "done", control: { stopReason: "completed" } }),
    ]);
    const provider: Provider = {
      id: "anthropic-like",
      capabilities: { ...inner.capabilities, passBack: "omit-as-run" },
      send: (req, signal) => inner.send(req, signal),
    };
    const res = await runGraph(
      db,
      "r-rewrite",
      buildReActGraph({
        id: "r-rewrite",
        planEnvelope: { allowedTools: ["skill", "read_file"], maxEffectClass: "read", allowOutsideRoot: false },
      }),
      { mode: "plan", projectRoot: project, stateDir: state, provider, registry: reg, skills },
    );
    expect(res.status).toBe("succeeded");
    const items = projectedTranscript(db, "r-rewrite").map((r) => loadTranscriptItem(db, r.blob_ref));
    expect(skillListDelivered(items)).toBe(true);
    skills.close();
  });

  test("fork/handover keeps skill.opened counts from source run up to the cut", () => {
    const db = openLog(":memory:");
    db.query("INSERT INTO runs (id, status, created_at) VALUES (?, 'running', ?)").run("r-src", NOW);
    const e1 = appendEvent(db, "r-src", "skill.opened", { name: "alpha", hash: "a".repeat(64), who: "model" }, { actor: "kernel" });
    const e2 = appendEvent(db, "r-src", "skill.opened", { name: "alpha", hash: "a".repeat(64), who: "user" }, { actor: "kernel" });
    db.query("INSERT INTO runs (id, status, created_at) VALUES (?, 'running', ?)").run("r-next", NOW);
    appendEvent(db, "r-next", "session.handover", { fromRunId: "r-src" }, { actor: "kernel" });
    appendEvent(db, "r-next", "skill.opened", { name: "beta", hash: "b".repeat(64), who: "model" }, { actor: "kernel" });
    expect(skillOpenCounts(db, "r-next").get("alpha")).toBe(2);
    expect(skillOpenCounts(db, "r-next").get("beta")).toBe(1);

    db.query("INSERT INTO runs (id, status, created_at) VALUES (?, 'running', ?)").run("r-fork", NOW);
    appendEvent(db, "r-fork", "session.handover", { fromRunId: "r-src", cut: { seq: e2.seq } }, { actor: "kernel" });
    expect(e1.seq).toBeLessThan(e2.seq);
    expect(skillOpenCounts(db, "r-fork").get("alpha")).toBe(1);
    expect(skillOpenCounts(db, "r-fork").get("beta")).toBeUndefined();
  });
});
