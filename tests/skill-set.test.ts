import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Approver } from "../src/outside/approvals.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { makeSkillApprovalCheck, skillOutsideItem } from "../src/skills/skill-approval.ts";
import { SkillSet, skillKeyOf } from "../src/skills/skill-set.ts";
import { touchedRelativePaths } from "../src/skills/skill-paths.ts";

const person: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };
const NOW = "2026-01-01T00:00:00.000Z";
const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "skill-set-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSkill(base: string, name: string, body: string, opts?: { front?: Record<string, unknown>; extra?: Record<string, string> }): string {
  const dir = join(base, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  const front: Record<string, unknown> = {
    name,
    description: opts?.front?.description ?? `Help with ${name}`,
    ...opts?.front,
  };
  const lines = Object.entries(front).map(([k, v]) => {
    if (Array.isArray(v)) return `${k}:\n${v.map((x) => `  - ${JSON.stringify(x)}`).join("\n")}`;
    if (v && typeof v === "object") {
      return `${k}:\n${Object.entries(v as Record<string, unknown>)
        .map(([nk, nv]) =>
          Array.isArray(nv)
            ? `  ${nk}:\n${nv.map((x) => `    - ${JSON.stringify(x)}`).join("\n")}`
            : `  ${nk}: ${JSON.stringify(nv)}`,
        )
        .join("\n")}`;
    }
    return `${k}: ${JSON.stringify(v)}`;
  });
  writeFileSync(join(dir, "SKILL.md"), `---\n${lines.join("\n")}\n---\n${body}\n`, "utf8");
  for (const [rel, content] of Object.entries(opts?.extra ?? {})) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return dir;
}

function makeSet(
  state: string,
  project: string,
  opts?: { home?: string; trusted?: boolean; attended?: boolean; toolNames?: string[]; isApproved?: (s: { name: string }) => boolean },
): SkillSet {
  return new SkillSet({
    ...(opts?.home !== undefined ? { home: opts.home } : {}),
    projectRoot: project,
    projectTrusted: opts?.trusted ?? true,
    stateDir: state,
    attended: opts?.attended ?? true,
    toolNames: new Set(opts?.toolNames ?? ["read_file", "write_file"]),
    isApproved: opts?.isApproved ?? makeSkillApprovalCheck(state, project),
  });
}

function markClean(set: SkillSet, name: string): void {
  const skill = set.skill(name)!;
  set.checkStore.saveCheck({ hash: skill.hash, outcome: "clean", findings: [], model: "m", at: NOW });
  set.refresh();
}

describe("SkillSet", () => {
  test("check states: missing/unchecked holds project skill and marks user skill unchecked", () => {
    const base = tempDir();
    const state = join(base, "state");
    const home = join(base, "home");
    const project = join(base, "project");
    writeSkill(home, "user-one", "user body");
    writeSkill(project, "proj-one", "project body");

    const set = makeSet(state, project, { home });
    expect(set.status("user-one")?.state).toBe("unchecked");
    expect(set.status("user-one")?.usable).toBe(true);
    expect(set.status("user-one")?.unchecked).toBe(true);
    expect(set.status("proj-one")?.state).toBe("held");
    expect(set.status("proj-one")?.usable).toBe(false);
    expect(set.open("proj-one", undefined, "model").ok).toBe(false);
    expect(set.open("user-one", undefined, "model").ok).toBe(true);
    expect(set.refusedFile(join(project, ".agents", "skills", "proj-one", "SKILL.md"))).toContain("safety check");

    markClean(set, "proj-one");
    expect(set.status("proj-one")?.state).toBe("on");
    expect(set.status("proj-one")?.usable).toBe(true);
    expect(set.refusedFile(join(project, ".agents", "skills", "proj-one", "SKILL.md"))).toBeNull();
    set.close();
  });

  test("flagged project skill is off until acceptedHash matches; flagged user skill stays on with warning", () => {
    const base = tempDir();
    const state = join(base, "state");
    const home = join(base, "home");
    const project = join(base, "project");
    writeSkill(home, "user-flag", "user body");
    writeSkill(project, "proj-flag", "project body");

    const set = makeSet(state, project, { home });
    const proj = set.skill("proj-flag")!;
    const user = set.skill("user-flag")!;
    set.checkStore.saveCheck({ hash: proj.hash, outcome: "flagged", findings: [{ kind: "prompt", quote: "project body" }], model: "m", at: NOW });
    set.checkStore.saveCheck({ hash: user.hash, outcome: "flagged", findings: [{ kind: "prompt", quote: "user body" }], model: "m", at: NOW });
    set.refresh();

    expect(set.status("proj-flag")?.state).toBe("flagged");
    expect(set.status("proj-flag")?.usable).toBe(false);
    expect(set.status("user-flag")?.usable).toBe(true);
    expect(set.status("user-flag")?.warning).toContain("flagged");
    expect(set.warnings().some((w) => w.message.includes("user-flag"))).toBe(true);

    set.settingsStore.set(skillKeyOf(proj), { acceptedHash: proj.hash }, person);
    set.refresh();
    expect(set.status("proj-flag")?.state).toBe("on");
    expect(set.status("proj-flag")?.usable).toBe(true);
    set.close();
  });

  test("project skill with scripts needs approval or authored record for its exact hash", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    const dir = writeSkill(project, "with-script", "run helper", { extra: { "helper.sh": "echo hi\n" } });

    const set = makeSet(state, project);
    const skill = set.skill("with-script")!;
    set.checkStore.saveCheck({ hash: skill.hash, outcome: "clean", findings: [], model: "m", at: NOW });
    set.refresh();
    expect(set.status("with-script")?.state).toBe("needs-approval");
    expect(set.open("with-script", undefined, "model").ok).toBe(false);

    // Approve through OutsideApprovals
    const item = skillOutsideItem(skill, project)!;
    const seen = inspectItem(item, { projectRoot: project });
    new OutsideApprovals(state).approve(item, seen, person);
    set.refresh();
    expect(set.status("with-script")?.state).toBe("on");
    expect(set.open("with-script", undefined, "model").ok).toBe(true);

    // One changed byte turns off that skill until approved again
    writeFileSync(join(dir, "helper.sh"), "echo bye\n", "utf8");
    const reopened = set.open("with-script", undefined, "model");
    expect(reopened.ok).toBe(false);
    if (!reopened.ok) {
      expect(reopened.changed).toBe(true);
      expect(reopened.reason).toContain("approval");
    }

    // Authored record for the new hash re-enables it (after clean check)
    const updated = set.skill("with-script")!;
    set.authoredStore.record({ dir, hash: updated.hash, runId: "r1", at: NOW });
    set.checkStore.saveCheck({ hash: updated.hash, outcome: "clean", findings: [], model: "m", at: NOW });
    set.refresh();
    expect(set.status("with-script")?.state).toBe("on");
    set.close();
  });

  test("changed text-only project skill refuses with 'skill X changed'; changed user skill opens new text", () => {
    const base = tempDir();
    const state = join(base, "state");
    const home = join(base, "home");
    const project = join(base, "project");
    const projDir = writeSkill(project, "proj-text", "old project");
    const userDir = writeSkill(home, "user-text", "old user");

    const set = makeSet(state, project, { home });
    markClean(set, "proj-text");
    markClean(set, "user-text");

    writeFileSync(join(projDir, "SKILL.md"), `---\nname: "proj-text"\ndescription: "Help"\n---\nnew project\n`, "utf8");
    const pOpen = set.open("proj-text", undefined, "model");
    expect(pOpen.ok).toBe(false);
    if (!pOpen.ok) expect(pOpen.reason).toBe("skill proj-text changed");
    expect(set.status("proj-text")?.state).toBe("held");

    writeFileSync(join(userDir, "SKILL.md"), `---\nname: "user-text"\ndescription: "Help"\n---\nnew user\n`, "utf8");
    const uOpen = set.open("user-text", undefined, "model");
    expect(uOpen.ok).toBe(true);
    if (uOpen.ok) expect(uOpen.text).toContain("new user");
    expect(set.status("user-text")?.unchecked).toBe(true);
    expect(set.checksNeeded().some((s) => s.name === "user-text")).toBe(true);
    set.close();
  });

  test("same-job pairs: user beats project, same-layer conflicts until picked, loser names winner", () => {
    const base = tempDir();
    const state = join(base, "state");
    const home = join(base, "home");
    const project = join(base, "project");
    writeSkill(home, "user-fmt", "format");
    writeSkill(project, "proj-fmt", "format");
    writeSkill(project, "proj-a", "a");
    writeSkill(project, "proj-b", "b");

    const set = makeSet(state, project, { home });
    for (const n of ["user-fmt", "proj-fmt", "proj-a", "proj-b"]) markClean(set, n);
    const uf = set.skill("user-fmt")!;
    const pf = set.skill("proj-fmt")!;
    const pa = set.skill("proj-a")!;
    const pb = set.skill("proj-b")!;
    set.checkStore.savePair({ a: uf.hash, b: pf.hash, sameJob: true, contradict: false, why: "same", model: "m", at: NOW });
    set.checkStore.savePair({ a: pa.hash, b: pb.hash, sameJob: true, contradict: false, why: "same", model: "m", at: NOW });
    set.refresh();

    expect(set.status("user-fmt")?.state).toBe("on");
    expect(set.status("proj-fmt")?.state).toBe("pair-loser");
    expect(set.status("proj-fmt")?.winner).toBe("user-fmt");
    const refused = set.open("proj-fmt", undefined, "model");
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.reason).toContain("user-fmt");

    expect(set.status("proj-a")?.state).toBe("pair-conflict");
    expect(set.status("proj-b")?.state).toBe("pair-conflict");
    expect(set.open("proj-a", undefined, "model").ok).toBe(false);
    expect(set.open("proj-a", undefined, "user").ok).toBe(true);

    set.settingsStore.choose(
      { ...skillKeyOf(pa), hash: pa.hash },
      { ...skillKeyOf(pb), hash: pb.hash },
      { ...skillKeyOf(pb), hash: pb.hash },
      person,
    );
    set.refresh();
    expect(set.status("proj-b")?.state).toBe("on");
    expect(set.status("proj-a")?.state).toBe("pair-loser");
    expect(set.status("proj-a")?.winner).toBe("proj-b");
    expect(set.refusedFile(join(project, ".agents", "skills", "proj-a", "SKILL.md"))).toContain("proj-b");
    set.close();
  });

  test("manualOnly, use=off, requiresTools, paths, and liftRefusal", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    writeSkill(project, "manual-s", "m", { front: { "disable-model-invocation": true } });
    writeSkill(project, "off-s", "o");
    writeSkill(project, "need-tool", "t", { front: { metadata: { "requires-tools": ["missing_tool"] } } });
    writeSkill(project, "api-s", "a", { front: { paths: ["src/api/**/*.ts"] } });

    const set = makeSet(state, project, { toolNames: ["read_file"] });
    for (const n of ["manual-s", "off-s", "need-tool", "api-s"]) markClean(set, n);
    set.settingsStore.set(skillKeyOf(set.skill("off-s")!), { use: "off" }, person);
    set.refresh();

    expect(set.hasSkillTool()).toBe(true);
    expect(set.listable([]).map((s) => s.name)).toEqual([]);
    const touched = touchedRelativePaths(
      [
        { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id: "c1", idGenerated: false, name: "read_file", args: { path: "src/api/routes.ts" } }] },
        { kind: "tool_result", toolCallId: "c1", ok: true, content: "ok" },
      ],
      project,
    );
    expect(set.listable(touched).map((s) => s.name)).toEqual(["api-s"]);
    expect(set.search("api", 10, []).map((s) => s.name)).toEqual([]);
    expect(set.search("api", 10, touched).map((s) => s.name)).toEqual(["api-s"]);

    expect(set.open("manual-s", undefined, "model").ok).toBe(false);
    expect(set.open("manual-s", undefined, "user").ok).toBe(true);
    expect(set.status("off-s")?.state).toBe("off");
    expect(set.open("off-s", undefined, "model").ok).toBe(false);
    expect(set.status("need-tool")?.state).toBe("missing-tool");

    expect(set.liftRefusal("off-s")).toBe(true);
    expect(set.open("off-s", undefined, "model").ok).toBe(true);
    expect(set.refusedFile(join(project, ".agents", "skills", "off-s", "SKILL.md"))).toBeNull();
    set.close();
  });

  test("frontmatter requires-tools parsed as array blocks skill when missing", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    const dir = join(project, ".agents", "skills", "needs-x");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "SKILL.md"),
      "---\nname: needs-x\ndescription: needs tool x\nmetadata:\n  requires-tools: [tool_x]\n---\nbody\n",
      "utf8",
    );
    const set = makeSet(state, project, { toolNames: ["read_file"] });
    markClean(set, "needs-x");
    expect(set.status("needs-x")?.state).toBe("missing-tool");
    set.setToolNames(new Set(["read_file", "tool_x"]));
    expect(set.status("needs-x")?.state).toBe("on");
    set.close();
  });

  test("one changed byte in a sibling file turns off only that skill", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    const aDir = writeSkill(project, "skill-a", "body a", { extra: { "notes.md": "hello\n" } });
    writeSkill(project, "skill-b", "body b");
    const set = makeSet(state, project);
    markClean(set, "skill-a");
    markClean(set, "skill-b");

    writeFileSync(join(aDir, "notes.md"), "hellO\n", "utf8");
    expect(set.open("skill-a", undefined, "model").ok).toBe(false);
    expect(set.open("skill-b", undefined, "model").ok).toBe(true);
    set.close();
  });
});
