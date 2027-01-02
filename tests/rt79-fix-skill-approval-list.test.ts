import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustFolder } from "../src/config/folder-trust.ts";
import { openLog } from "../src/core/event-log.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { startTurn, type SessionDeps } from "../src/daemon/sessions/turns.ts";
import { runGraph } from "../src/graph/executor.ts";
import { skillOutsideOpenRequest } from "../src/graph/engine/outside-open-ask.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { openSkillSet } from "../src/runtime/skills-home.ts";
import { skillOutsideItem } from "../src/skills/skill-approval.ts";
import { SkillSet } from "../src/skills/skill-set.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const person: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };
const roots: string[] = [];
afterEach(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});

function writeSkill(base: string, name: string, body: string, extraFiles: Record<string, string> = {}): string {
  const dir = join(base, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(`desc ${name}`)}\n---\n${body}\n`, "utf8");
  for (const [rel, content] of Object.entries(extraFiles)) writeFileSync(join(dir, rel), content, "utf8");
  return dir;
}

function skillSet(base: string) {
  const state = join(base, "state");
  const project = join(base, "project");
  const home = join(base, "home");
  mkdirSync(state, { recursive: true });
  mkdirSync(project, { recursive: true });
  mkdirSync(home, { recursive: true });
  trustFolder(state, project);
  writeSkill(project, "alpha", "ALPHA BODY", { "run.sh": "echo a\n" });
  writeSkill(project, "beta", "BETA BODY", { "run.sh": "echo b\n" });
  const set = openSkillSet({ stateDir: state, projectRoot: project, attended: true, toolNames: new Set(["skill"]), env: { KOICHI_SKILLS_HOME: home } });
  const approvals = new OutsideApprovals(state);
  for (const name of ["alpha", "beta"]) {
    const sk = set.skill(name)!;
    set.checkStore.saveCheck({ hash: sk.hash, outcome: "clean", findings: [], model: "m", at: NOW });
    const item = skillOutsideItem(sk, project)!;
    approvals.approve(item, inspectItem(item, { projectRoot: project }), person);
  }
  set.checkStore.savePair({
    a: set.skill("alpha")!.hash,
    b: set.skill("beta")!.hash,
    sameJob: false,
    contradict: false,
    why: "different jobs",
    model: "m",
    at: NOW,
  });
  set.refresh();
  return { state, project, set, approvals };
}

test("removing one skill approval in a running turn drops it from list, search and status", async () => {
  const base = mkdtempSync(join(tmpdir(), "rt79-fix-skill-list-"));
  roots.push(base);
  const { state, project, set, approvals } = skillSet(base);
  expect(set.status("alpha")?.state).toBe("on");
  expect(set.status("beta")?.state).toBe("on");

  let listedAfterRemoval: string[] = [];
  let searchedAfterRemoval: string[] = [];
  let statusesAfterRemoval: { name: string; state: string }[] = [];
  const provider = createStubProvider((_req: any, turn: number) => {
    if (turn === 0) {
      approvals.remove("skill", "alpha");
      listedAfterRemoval = set.listable().map((s) => s.name);
      searchedAfterRemoval = set.search("alpha ALPHA").map((s) => s.name);
      statusesAfterRemoval = set.statuses().map((s) => ({ name: s.name, state: s.state }));
      return stubTurn({ calls: [{ id: "c0", name: "skill", args: {} }], usage: { inputTokens: 1, outputTokens: 1 } });
    }
    if (turn === 1) return stubTurn({ calls: [{ id: "c1", name: "skill", args: { name: "beta" } }], usage: { inputTokens: 1, outputTokens: 1 } });
    if (turn === 2) return stubTurn({ calls: [{ id: "c2", name: "skill", args: { name: "alpha" } }], usage: { inputTokens: 1, outputTokens: 1 } });
    if (turn === 3) return stubTurn({ calls: [{ id: "c3", name: "skill", args: { name: "beta" } }], usage: { inputTokens: 1, outputTokens: 1 } });
    return stubTurn({ text: "done", control: { stopReason: "completed" }, usage: { inputTokens: 1, outputTokens: 1 } });
  });
  const db = openLog(":memory:");
  try {
    const reg = defaultCatalog().withSkill(defaultRegistry(), true);
    const res = await runGraph(
      db,
      "r-two-skills",
      buildReActGraph({ id: "r-two-skills", planEnvelope: { allowedTools: ["skill"], maxEffectClass: "read", allowOutsideRoot: false } }),
      { mode: "build", projectRoot: project, stateDir: state, provider: provider as any, registry: reg, skills: set, attended: true },
    );
    expect(res.status).toBe("succeeded");
    const events = db.query("SELECT payload FROM events WHERE run_id = ? AND kind = 'skill.opened' ORDER BY id").all("r-two-skills") as { payload: string }[];
    const opened = events.map((e) => (JSON.parse(e.payload) as { name: string }).name);
    const results = db
      .query("SELECT payload FROM events WHERE run_id = ? AND kind = 'tool.result' ORDER BY id")
      .all("r-two-skills") as { payload: string }[];
    const parsedResults = results.map((r) => {
      const p = JSON.parse(r.payload) as Record<string, unknown>;
      return { ok: p.ok, tool: p.tool, output: String(p.output ?? p.error ?? "") };
    });
    const listResult = parsedResults[0]!;
    expect(listResult.output).not.toContain("alpha");
    expect(listResult.output).toContain("beta");
    expect(opened.filter((n) => n === "beta")).toHaveLength(2);
    expect(opened).not.toContain("alpha");
    expect(set.status("alpha")?.state).toBe("needs-approval");
    expect(set.status("beta")?.state).toBe("on");
    expect(listedAfterRemoval).not.toContain("alpha");
    expect(searchedAfterRemoval).not.toContain("alpha");
    expect(statusesAfterRemoval).toEqual([
      { name: "alpha", state: "needs-approval" },
      { name: "beta", state: "on" },
    ]);
  } finally {
    db.close();
    set.close();
  }
});

test("an approval added during the turn does not activate that other skill until refresh", async () => {
  const base = mkdtempSync(join(tmpdir(), "rt79-fix-skill-added-"));
  roots.push(base);
  const { state, project, set, approvals } = skillSet(base);
  try {
    writeSkill(project, "charlie", "CHARLIE BODY", { "run.sh": "echo c\n" });
    set.refresh();
    const sk = set.skill("charlie")!;
    set.checkStore.saveCheck({ hash: sk.hash, outcome: "clean", findings: [], model: "m", at: NOW });
    set.refresh();
    expect(set.status("charlie")?.state).toBe("needs-approval");
    const item = skillOutsideItem(sk, project)!;
    approvals.approve(item, inspectItem(item, { projectRoot: project }), person);
    expect(set.status("charlie")?.state).toBe("needs-approval");
    expect(set.listable().map((s) => s.name)).not.toContain("charlie");
    expect(set.listable().map((s) => s.name)).toContain("alpha");
    set.refresh();
    expect(set.status("charlie")?.state).toBe("on");
  } finally {
    set.close();
  }
});

test("a removed approval is asked again on the next turn and approving turns it on", async () => {
  const base = mkdtempSync(join(tmpdir(), "rt79-fix-skill-next-turn-"));
  roots.push(base);
  const state = join(base, "state");
  const project = join(base, "project");
  const home = join(base, "home");
  mkdirSync(state, { recursive: true });
  mkdirSync(project, { recursive: true });
  mkdirSync(home, { recursive: true });
  trustFolder(state, project);
  writeSkill(project, "scr", "SCRIPT BODY", { "run.sh": "echo hi\n" });
  const savedHome = process.env.KOICHI_SKILLS_HOME;
  const savedConfig = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_SKILLS_HOME = home;
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  const probe = openSkillSet({ stateDir: state, projectRoot: project, attended: true, toolNames: new Set(["skill"]), env: process.env });
  const sk = probe.skill("scr")!;
  probe.checkStore.saveCheck({ hash: sk.hash, outcome: "clean", findings: [], model: "m", at: NOW });
  const item = skillOutsideItem(sk, project)!;
  const approvals = new OutsideApprovals(state);
  approvals.approve(item, inspectItem(item, { projectRoot: project }), person);
  probe.refresh();
  expect(probe.status("scr")?.state).toBe("on");
  probe.close();

  const db = openLog(":memory:");
  try {
    const sessions = new SessionStore(db);
    const session = sessions.create({ projectRoot: project, mode: "build", attended: true });
    let refusedInTurnOne = false;
    const deps: SessionDeps = {
      db,
      sessions,
      fanout: new Fanout({ db, sessions }),
      stateDir: state,
      catalog: defaultCatalog(),
      providerFactory: () =>
        createStubProvider((_req, turn) => {
          if (turn === 0) {
            const skills = sessions.get(session.sessionId)!.skills!;
            const rc = { opts: { skills, stateDir: state, projectRoot: project } } as never;
            expect(skills.status("scr")?.state).toBe("on");
            expect(skillOutsideOpenRequest(rc, "skill", { name: "scr" })).toBeNull();
            approvals.remove("skill", "scr");
            expect(skills.status("scr")?.state).toBe("needs-approval");
            expect(skills.approvalRemoved("scr")).toBe(true);
            expect(skillOutsideOpenRequest(rc, "skill", { name: "scr" })).toBeNull();
            expect(skills.open("scr", undefined, "model").ok).toBe(false);
            refusedInTurnOne = true;
          }
          return stubTurn({ text: "done", control: { stopReason: "completed" }, usage: { inputTokens: 1, outputTokens: 1 } });
        }),
    };
    startTurn(deps, session.sessionId, "first");
    await session.turn!.settled;
    expect(refusedInTurnOne).toBe(true);
    expect(session.turn).toBeNull();

    startTurn(deps, session.sessionId, "second");
    const skills = sessions.get(session.sessionId)!.skills!;
    const rc = { opts: { skills, stateDir: state, projectRoot: project } } as never;
    expect(skills.approvalRemoved("scr")).toBe(false);
    const req = skillOutsideOpenRequest(rc, "skill", { name: "scr" });
    expect(req).not.toBeNull();
    await session.turn!.settled;

    approvals.approve(item, inspectItem(item, { projectRoot: project }), person);
    req!.onApproved?.();
    expect(skills.status("scr")?.state).toBe("on");
    expect(skills.approvalRemoved("scr")).toBe(false);
    expect(skills.open("scr", undefined, "model").ok).toBe(true);
  } finally {
    db.close();
    if (savedHome === undefined) delete process.env.KOICHI_SKILLS_HOME;
    else process.env.KOICHI_SKILLS_HOME = savedHome;
    if (savedConfig === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = savedConfig;
  }
});

test("approving a withdrawn skill again forgets the withdrawal in the same turn", () => {
  const base = mkdtempSync(join(tmpdir(), "rt79-fix-skill-reapprove-"));
  roots.push(base);
  const { project, set, approvals } = skillSet(base);
  try {
    const item = skillOutsideItem(set.skill("alpha")!, project)!;
    approvals.remove("skill", "alpha");
    expect(set.status("alpha")?.state).toBe("needs-approval");
    expect(set.approvalRemoved("alpha")).toBe(true);
    approvals.approve(item, inspectItem(item, { projectRoot: project }), person);
    expect(set.status("alpha")?.state).toBe("on");
    expect(set.approvalRemoved("alpha")).toBe(false);
    expect(set.listable().map((s) => s.name)).toContain("alpha");
  } finally {
    set.close();
  }
});

test("status(name) checks approval for one skill and list calls once per skill", () => {
  const base = mkdtempSync(join(tmpdir(), "rt79-fix-skill-count-"));
  roots.push(base);
  const state = join(base, "state");
  const project = join(base, "project");
  mkdirSync(state, { recursive: true });
  mkdirSync(project, { recursive: true });
  for (let i = 0; i < 200; i++) {
    writeSkill(project, `s-${String(i).padStart(3, "0")}`, `BODY ${i}`, { "run.sh": "echo hi\n" });
  }
  let calls = 0;
  const set = new SkillSet({
    projectRoot: project,
    projectTrusted: true,
    stateDir: state,
    attended: true,
    toolNames: new Set(["skill"]),
    isApproved: () => {
      calls++;
      return true;
    },
  });
  try {
    calls = 0;
    expect(set.status("s-000")).not.toBeNull();
    expect(calls).toBeLessThanOrEqual(1);
    calls = 0;
    expect(set.statuses()).toHaveLength(200);
    expect(calls).toBeLessThanOrEqual(200);
    calls = 0;
    set.listable();
    expect(calls).toBeLessThanOrEqual(200);
  } finally {
    set.close();
  }
}, 20_000);
