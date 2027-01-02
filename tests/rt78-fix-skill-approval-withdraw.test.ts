import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustFolder } from "../src/config/folder-trust.ts";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest, Provider, StreamEvent } from "../src/providers/types.ts";
import { openSkillSet } from "../src/runtime/skills-home.ts";
import { skillOutsideItem } from "../src/skills/skill-approval.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const person: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };
const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rt78-withdraw-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSkill(base: string, name: string, body: string, extraFiles: Record<string, string> = {}): string {
  const dir = join(base, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(`desc ${name}`)}\n---\n${body}\n`,
    "utf8",
  );
  for (const [rel, content] of Object.entries(extraFiles)) writeFileSync(join(dir, rel), content, "utf8");
  return dir;
}

function approvedScriptSkill(base: string, state: string, project: string, name: string) {
  mkdirSync(state, { recursive: true });
  mkdirSync(project, { recursive: true });
  trustFolder(state, project);
  writeSkill(project, name, "SCRIPT_SKILL_BODY", { "run.sh": "echo hi\n" });
  const set = openSkillSet({ stateDir: state, projectRoot: project, attended: true, toolNames: new Set(["skill"]), env: { KOICHI_SKILLS_HOME: join(base, "home") } });
  const sk = set.skill(name)!;
  set.checkStore.saveCheck({ hash: sk.hash, outcome: "clean", findings: [], model: "m", at: NOW });
  const item = skillOutsideItem(sk, project)!;
  new OutsideApprovals(state).approve(item, inspectItem(item, { projectRoot: project }), person);
  set.refresh();
  expect(set.status(name)?.state).toBe("on");
  return { set, sk, item };
}

test("a removed approval refuses the open and the skill file in the same turn", () => {
  const base = tempDir();
  const state = join(base, "state");
  const project = join(base, "project");
  const { set, item } = approvedScriptSkill(base, state, project, "scr");
  const file = join(item.run.type === "folder" ? item.run.path : "", "SKILL.md");
  expect(set.open("scr", undefined, "model").ok).toBe(true);
  expect(set.refusedFile(file)).toBeNull();

  new OutsideApprovals(state).remove("skill", "scr");
  const res = set.open("scr", undefined, "model");
  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.reason).toContain("needs approval");
  expect(set.status("scr")?.state).toBe("needs-approval");
  expect(set.refusedFile(file)).toBeNull();
  set.close();
});

test("turning a skill off refuses the open and the skill file in the same turn", () => {
  const base = tempDir();
  const state = join(base, "state");
  const project = join(base, "project");
  const { set, item } = approvedScriptSkill(base, state, project, "scr");
  const file = join(item.run.type === "folder" ? item.run.path : "", "SKILL.md");
  set.settingsStore.set({ layer: "project", name: "scr", dir: item.run.type === "folder" ? item.run.path : "" }, { use: "off" }, person);
  const res = set.open("scr", undefined, "model");
  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.reason).toContain("turned off");
  expect(set.refusedFile(file)).toContain("turned off");
  expect(set.status("scr")?.state).toBe("off");
  set.close();
});

test("an approval removed during a run stops a second skill open in that run", async () => {
  const base = tempDir();
  const state = join(base, "state");
  const project = join(base, "project");
  const { set } = approvedScriptSkill(base, state, project, "scr");
  const approvals = new OutsideApprovals(state);
  let removed = false;
  let calls = 0;
  const provider: Provider = {
    id: "fake",
    capabilities: { passBack: "none", streaming: false, streamingToolCalls: false },
    send(_req: CompiledRequest, _signal: AbortSignal): AsyncIterable<StreamEvent> {
      calls++;
      if (calls === 1) {
        return (async function* () {
          yield { type: "tool_call", index: 0, id: "c1", name: "skill", args: { name: "scr" } };
          yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
          yield { type: "finish", reason: "tool_calls" };
        })();
      }
      if (calls === 2 && !removed) {
        removed = true;
        approvals.remove("skill", "scr");
      }
      const again = calls === 2;
      return (async function* () {
        if (again) {
          yield { type: "tool_call", index: 0, id: "c2", name: "skill", args: { name: "scr" } };
          yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
          yield { type: "finish", reason: "tool_calls" };
        } else {
          yield { type: "text", delta: "done" };
          yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
          yield { type: "finish", reason: "stop" };
        }
      })();
    },
  };
  const db = openLog(":memory:");
  try {
    const reg = defaultCatalog().withSkill(defaultRegistry(), true);
    const res = await runGraph(
      db,
      "r-withdraw",
      buildReActGraph({ id: "r-withdraw", planEnvelope: { allowedTools: ["skill"], maxEffectClass: "read", allowOutsideRoot: false } }),
      { mode: "build", projectRoot: project, stateDir: state, provider, registry: reg, skills: set, attended: true },
    );
    expect(res.status).toBe("succeeded");
    expect(res.events.filter((e) => e.kind === "skill.opened")).toHaveLength(1);
    expect(set.status("scr")?.state).toBe("needs-approval");
    expect(set.open("scr", undefined, "model").ok).toBe(false);
  } finally {
    db.close();
    set.close();
  }
});
