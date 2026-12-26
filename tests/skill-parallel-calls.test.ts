import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { SkillSet, skillKeyOf } from "../src/skills/skill-set.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "skill-parallel-")));
  roots.push(base);
  const [home, project, state] = ["home", "project", "state"].map((d) => join(base, d)) as [string, string, string];
  const write = (root: string, name: string, body: string) => {
    const dir = join(root, ".agents", "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: about ${name}\n---\n${body}\n`);
  };
  write(home, "good-skill", "GOOD_BODY");
  write(project, "off-skill", "NEEDLE_IN_OFF_SKILL");
  writeFileSync(join(project, "a.txt"), "NEEDLE_IN_FILE\n");
  const skills = new SkillSet({
    home,
    projectRoot: project,
    projectTrusted: true,
    stateDir: state,
    attended: true,
    toolNames: new Set(["read_file", "skill"]),
    isApproved: () => false,
  });
  for (const name of ["good-skill", "off-skill"]) {
    skills.checkStore.saveCheck({ hash: skills.skill(name)!.hash, outcome: "clean", findings: [], model: "m", at: "2026-01-01T00:00:00.000Z" });
  }
  skills.settingsStore.set(skillKeyOf(skills.skill("off-skill")!), { use: "off" }, { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] });
  skills.refresh();
  return { project, state, skills };
}

async function toolResults(calls: { id: string; name: string; args: Record<string, unknown> }[]): Promise<Map<string, string>> {
  const { project, state, skills } = setup();
  const catalog = defaultCatalog();
  const provider = createStubProvider([stubTurn({ calls }), stubTurn({ text: "done" })]);
  const db = openLog(":memory:");
  try {
    await runGraph(db, "r1", buildReActGraph({ id: "r1", tier: "direct", prompt: "go" }), {
      mode: "build",
      projectRoot: project,
      stateDir: state,
      provider,
      registry: catalog.withSkill(catalog.base, true),
      attended: true,
      skills,
    });
    const messages = provider.requests.at(-1)!.body.messages as { role: string; tool_call_id?: string; content: unknown }[];
    return new Map(messages.filter((m) => m.role === "tool").map((m) => [m.tool_call_id!, String(m.content)]));
  } finally {
    db.close();
  }
}

test("a skill opens when the model asks for it together with other reads", async () => {
  const out = await toolResults([
    { id: "c1", name: "skill", args: { name: "good-skill" } },
    { id: "c2", name: "read_file", args: { path: "a.txt" } },
    { id: "c3", name: "read_file", args: { path: "a.txt" } },
    { id: "c4", name: "skill", args: { query: "good" } },
  ]);
  expect(out.get("c1")).toContain("GOOD_BODY");
  expect(out.get("c2")).toContain("NEEDLE_IN_FILE");
  expect(out.get("c4")).toContain("good-skill");
});

test("parallel searches and reads leave a switched-off skill out", async () => {
  const out = await toolResults([
    { id: "c1", name: "search_corpus", args: { pattern: "NEEDLE_IN" } },
    { id: "c2", name: "read_file", args: { path: ".agents/skills/off-skill/SKILL.md" } },
    { id: "c3", name: "read_file", args: { path: "a.txt" } },
  ]);
  expect(out.get("c1")).toContain("NEEDLE_IN_FILE");
  expect(out.get("c3")).toContain("NEEDLE_IN_FILE");
  expect([...out.values()].join("\n")).not.toContain("NEEDLE_IN_OFF_SKILL");
});
