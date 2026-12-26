import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { loadTranscriptItem, ingestTranscriptItems } from "../src/core/transcript.ts";
import { estimateTokens } from "../src/context/measure.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { stripSkillTextForSummary } from "../src/graph/engine/skill-reopen.ts";
import { skillListDelivered } from "../src/graph/engine/skill-entries.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { makeSkillApprovalCheck } from "../src/skills/skill-approval.ts";
import { latestOpenedSkills } from "../src/skills/skill-events.ts";
import { SkillSet, skillKeyOf } from "../src/skills/skill-set.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const person = { clientId: "c1", name: "owner", kind: "human" as const, scopes: ["admin"] };
const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "skill-compact-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSkill(base: string, name: string, body: string, front?: Record<string, unknown>): string {
  const dir = join(base, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  const lines = [`name: ${JSON.stringify(name)}`, `description: ${JSON.stringify(`desc ${name}`)}`];
  for (const [k, v] of Object.entries(front ?? {})) lines.push(`${k}: ${JSON.stringify(v)}`);
  writeFileSync(join(dir, "SKILL.md"), `---\n${lines.join("\n")}\n---\n${body}\n`, "utf8");
  return dir;
}

function makeSet(state: string, project: string): SkillSet {
  const set = new SkillSet({
    projectRoot: project,
    projectTrusted: true,
    stateDir: state,
    attended: true,
    toolNames: new Set(["read_file", "skill"]),
    isApproved: makeSkillApprovalCheck(state, project),
  });
  for (const sk of set.all()) {
    set.checkStore.saveCheck({ hash: sk.hash, outcome: "clean", findings: [], model: "m", at: NOW });
  }
  set.refresh();
  return set;
}

describe("skills after compaction", () => {
  test("reopens newest skills newest-first within 5000/10000 token budgets and skips off/changed skills", async () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    mkdirSync(project, { recursive: true });
    writeSkill(project, "s-old", "A".repeat(26_000));
    writeSkill(project, "s-mid", "B".repeat(26_000));
    writeSkill(project, "s-new", "C".repeat(26_000));
    writeSkill(project, "s-off", "should never return");
    const changedDir = writeSkill(project, "s-chg", "original");
    writeSkill(project, "s-manual", "manual body", { "disable-model-invocation": true });

    const skills = makeSet(state, project);
    const db = openLog(":memory:");
    db.query("INSERT INTO runs (id, status, created_at) VALUES (?, 'running', ?)").run("r-prev", NOW);
    for (const name of ["s-old", "s-off", "s-chg", "s-mid", "s-manual", "s-new"]) {
      const sk = skills.skill(name)!;
      appendEvent(
        db,
        "r-prev",
        "skill.opened",
        { name, hash: sk.hash, who: name === "s-manual" ? "user" : "model" },
        { actor: "kernel" },
      );
    }
    const stored = ingestTranscriptItems(db, [{ source: "harness", item: { kind: "summary", text: "Earlier work summarized." } }]);
    appendEvent(db, "r-prev", "transcript.append", { items: stored.meta }, { actor: "kernel" });

    // Turn off s-off and change s-chg
    skills.settingsStore.set(skillKeyOf(skills.skill("s-off")!), { use: "off" }, person);
    writeFileSync(join(changedDir, "SKILL.md"), `---\nname: "s-chg"\ndescription: "desc"\n---\nchanged!\n`, "utf8");
    skills.refresh();

    const reg = defaultCatalog().withSkill(defaultRegistry(), true);
    const res = await runGraph(
      db,
      "r-after",
      buildReActGraph({
        id: "r-after",
        planEnvelope: { allowedTools: ["skill", "read_file"], maxEffectClass: "read", allowOutsideRoot: false },
      }),
      {
        mode: "plan",
        projectRoot: project,
        stateDir: state,
        handover: { fromRunId: "r-prev" },
        provider: createStubProvider([stubTurn({ text: "done", control: { stopReason: "completed" } })]),
        registry: reg,
        skills,
      },
    );
    expect(res.status).toBe("succeeded");

    const items = projectedTranscript(db, "r-after").map((r) => loadTranscriptItem(db, r.blob_ref));
    expect(skillListDelivered(items)).toBe(true);

    const reopened: { name: string; content: string }[] = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!;
      const next = items[i + 1];
      if (it.kind === "assistant" && it.toolCalls[0]?.name === "skill") {
        const args = it.toolCalls[0]!.args as { name?: string };
        if (args.name && next?.kind === "tool_result") {
          reopened.push({ name: args.name, content: next.content });
        }
      }
    }

    const names = reopened.map((r) => r.name);
    expect(names).not.toContain("s-off");
    expect(names).not.toContain("s-chg");
    expect(names).not.toContain("s-old");
    expect(names).toContain("s-new");
    expect(names).toContain("s-manual");
    expect(names).toContain("s-mid");
    expect(names.indexOf("s-new")).toBeLessThan(names.indexOf("s-manual"));
    expect(names.indexOf("s-manual")).toBeLessThan(names.indexOf("s-mid"));

    let total = 0;
    for (const r of reopened) {
      const tok = estimateTokens(r.content);
      expect(tok).toBeLessThanOrEqual(5_000);
      total += tok;
    }
    expect(total).toBeLessThanOrEqual(10_000);

    // Second compaction still remembers s-manual's originalWho === "user"
    const latest = latestOpenedSkills(db, "r-after");
    expect(latest.find((e) => e.name === "s-manual")?.originalWho).toBe("user");
    skills.close();
  });

  test("stripSkillTextForSummary omits skill bodies from summary input", () => {
    const cleaned = stripSkillTextForSummary([
      { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id: "c1", idGenerated: false, name: "skill", args: { name: "a" } }] },
      { kind: "tool_result", toolCallId: "c1", ok: true, content: "<untrusted-skill>SECRET_SKILL_BODY</untrusted-skill>" },
      { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id: "c2", idGenerated: false, name: "read_file", args: { path: "x.ts" } }] },
      { kind: "tool_result", toolCallId: "c2", ok: true, content: "normal file content" },
    ]);
    expect(cleaned[1]).toEqual({ kind: "tool_result", toolCallId: "c1", ok: true, content: "[skill output omitted from summary]" });
    expect(cleaned[3]).toEqual({ kind: "tool_result", toolCallId: "c2", ok: true, content: "normal file content" });
  });
});
