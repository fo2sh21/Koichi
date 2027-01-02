import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustFolder } from "../src/config/folder-trust.ts";
import { appendEvent, openLog } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { ingestTranscriptItems, loadTranscriptItem } from "../src/core/transcript.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { latestOpenedSkills, readSkillOpenedEvents } from "../src/skills/skill-events.ts";
import { SkillSet } from "../src/skills/skill-set.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rt78-manual-reopen-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSkill(base: string, name: string, body: string, front = ""): string {
  const dir = join(base, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  const lines = [`name: ${JSON.stringify(name)}`, `description: ${JSON.stringify(`desc ${name}`)}`];
  if (front) lines.push(front);
  writeFileSync(join(dir, "SKILL.md"), `---\n${lines.join("\n")}\n---\n${body}\n`, "utf8");
  return dir;
}

test("an opener's authority follows the skill content hash in recorded events", () => {
  const db = openLog(":memory:");
  try {
    db.query("INSERT INTO runs (id, status, created_at) VALUES (?, 'running', ?)").run("r-ev", NOW);
    appendEvent(db, "r-ev", "skill.opened", { name: "man", hash: "a".repeat(64), who: "user" }, { actor: "kernel" });
    appendEvent(db, "r-ev", "skill.opened", { name: "man", hash: "b".repeat(64), who: "compaction" }, { actor: "kernel" });
    appendEvent(db, "r-ev", "skill.opened", { name: "man", hash: "a".repeat(64), who: "compaction" }, { actor: "kernel" });
    const events = readSkillOpenedEvents(db, "r-ev");
    expect(events.at(-2)?.originalWho).toBe("compaction");
    expect(events.at(-1)?.originalWho).toBe("user");
    expect(latestOpenedSkills(db, "r-ev").find((e) => e.name === "man")?.hash).toBe("a".repeat(64));
  } finally {
    db.close();
  }
});

test("compaction compares the fresh skill content with the hash the person opened", () => {
  const base = tempDir();
  const state = join(base, "state");
  const home = join(base, "home");
  const project = join(base, "project");
  mkdirSync(state, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  const dir = writeSkill(home, "man", "OLD_USER_MANUAL_BODY", "disable-model-invocation: true");
  const set = new SkillSet({
    home,
    projectRoot: project,
    projectTrusted: true,
    stateDir: state,
    attended: true,
    toolNames: new Set(["skill"]),
    isApproved: () => false,
  });
  const v1 = set.skill("man")!;
  const unchanged = set.open("man", undefined, "compaction", { originalWho: "user", originalHash: v1.hash });
  expect(unchanged.ok).toBe(true);
  if (unchanged.ok) expect(unchanged.text).toContain("OLD_USER_MANUAL_BODY");

  writeFileSync(
    join(dir, "SKILL.md"),
    '---\nname: "man"\ndescription: "desc man"\ndisable-model-invocation: true\n---\nNEW_USER_MANUAL_BODY\n',
    "utf8",
  );
  const changed = set.open("man", undefined, "compaction", { originalWho: "user", originalHash: v1.hash });
  expect(changed.ok).toBe(false);
  if (!changed.ok) expect(changed.reason).toContain("only be called by the user");
  set.close();
});

test("compaction does not reopen a project manual skill whose content changed", async () => {
  const base = tempDir();
  const state = join(base, "state");
  const home = join(base, "home");
  const project = join(base, "project");
  mkdirSync(state, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  trustFolder(state, project);
  writeSkill(project, "man", "OLD_MANUAL_BODY", "disable-model-invocation: true");
  const set = new SkillSet({
    home,
    projectRoot: project,
    projectTrusted: true,
    stateDir: state,
    attended: true,
    toolNames: new Set(["skill"]),
    isApproved: () => false,
  });
  const v1 = set.skill("man")!;
  set.checkStore.saveCheck({ hash: v1.hash, outcome: "clean", findings: [], model: "m", at: NOW });
  set.refresh();
  expect(set.open("man", undefined, "model").ok).toBe(false);

  const db = openLog(":memory:");
  db.query("INSERT INTO runs (id, status, created_at) VALUES (?, 'running', ?)").run("r-prev", NOW);
  appendEvent(db, "r-prev", "skill.opened", { name: "man", hash: v1.hash, who: "user" }, { actor: "kernel" });
  const stored = ingestTranscriptItems(db, [{ source: "harness", item: { kind: "summary", text: "Earlier work summarized." } }]);
  appendEvent(db, "r-prev", "transcript.append", { items: stored.meta }, { actor: "kernel" });

  writeSkill(project, "man", "NEW_MANUAL_BODY", "disable-model-invocation: true");
  set.refresh();
  const v2 = set.skill("man")!;
  expect(v2.hash).not.toBe(v1.hash);
  set.checkStore.saveCheck({ hash: v2.hash, outcome: "clean", findings: [], model: "m", at: NOW });
  set.refresh();
  expect(set.open("man", undefined, "model").ok).toBe(false);

  const reg = defaultCatalog().withSkill(defaultRegistry(), true);
  const res = await runGraph(
    db,
    "r-after",
    buildReActGraph({ id: "r-after", planEnvelope: { allowedTools: ["skill"], maxEffectClass: "read", allowOutsideRoot: false } }),
    {
      mode: "plan",
      projectRoot: project,
      stateDir: state,
      handover: { fromRunId: "r-prev" },
      provider: createStubProvider([stubTurn({ text: "done", control: { stopReason: "completed" } })]),
      registry: reg,
      skills: set,
    },
  );
  expect(res.status).toBe("succeeded");
  const rows = projectedTranscript(db, "r-after").map((r) => loadTranscriptItem(db, r.blob_ref));
  const contents = rows.filter((r) => r.kind === "tool_result").map((r) => (r.kind === "tool_result" ? r.content : ""));
  expect(contents.some((t) => t.includes("NEW_MANUAL_BODY"))).toBe(false);
  db.close();
  set.close();
});
