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
import type { Skill } from "../src/skills/types.ts";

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

  test("acceptedHash lifts a saved unchecked project skill keeping unchecked mark, but never a null check", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    const neverDir = writeSkill(project, "proj-null", "body");
    const unchkDir = writeSkill(project, "proj-unchk", "body");

    const set = makeSet(state, project);
    const pNull = set.skill("proj-null")!;
    const pUnchk = set.skill("proj-unchk")!;

    // acceptedHash on a null check (never asked) must NOT lift it
    set.settingsStore.set(skillKeyOf(pNull), { acceptedHash: pNull.hash }, person);
    set.checkStore.saveCheck({ hash: pUnchk.hash, outcome: "unchecked", findings: [], model: "", at: NOW });
    set.settingsStore.set(skillKeyOf(pUnchk), { acceptedHash: pUnchk.hash }, person);
    set.refresh();

    expect(set.status("proj-null")?.state).toBe("held");
    expect(set.status("proj-null")?.usable).toBe(false);
    expect(set.refusedFile(join(neverDir, "SKILL.md"))).not.toBeNull();

    expect(set.status("proj-unchk")?.state).toBe("on");
    expect(set.status("proj-unchk")?.usable).toBe(true);
    expect(set.status("proj-unchk")?.unchecked).toBe(true);
    expect(set.refusedFile(join(unchkDir, "SKILL.md"))).toBeNull();
    expect(set.open("proj-unchk", undefined, "model").ok).toBe(true);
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

    expect(set.liftRefusal("off-s").ok).toBe(false);
    expect(set.open("off-s", undefined, "model").ok).toBe(false);
    expect(set.open("off-s", undefined, "user").ok).toBe(false);
    expect(set.refusedFile(join(project, ".agents", "skills", "off-s", "SKILL.md"))).toContain("turned off");

    expect(set.liftRefusal("manual-s").ok).toBe(true);
    expect(set.open("manual-s", undefined, "model").ok).toBe(true);
    expect(set.open("manual-s", undefined, "compaction").ok).toBe(true);
    expect(set.listable(touched).some((s) => s.name === "manual-s")).toBe(false);
    expect(set.search("manual", 10, touched)).toEqual([]);
    set.close();
  });

  test("liftRefusal lifts only pair-loser, pair-conflict, and manual; never off, scripts, flagged, held, or missing-tool", () => {
    const base = tempDir();
    const state = join(base, "state");
    const home = join(base, "home");
    const project = join(base, "project");
    writeSkill(project, "off-s", "off");
    const scriptDir = writeSkill(project, "script-s", "script", { extra: { "run.sh": "echo hi\n" } });
    writeSkill(project, "flagged-s", "flag");
    writeSkill(project, "held-s", "held");
    writeSkill(project, "tool-s", "tool", { front: { metadata: { "requires-tools": ["nope"] } } });
    writeSkill(project, "manual-s", "manual", { front: { "disable-model-invocation": true } });
    writeSkill(home, "user-win", "same");
    const loserDir = writeSkill(project, "proj-lose", "same");
    writeSkill(project, "pair-x", "x");
    writeSkill(project, "pair-y", "y");

    const set = makeSet(state, project, { home, toolNames: ["read_file"] });
    for (const n of ["off-s", "script-s", "tool-s", "manual-s", "user-win", "proj-lose", "pair-x", "pair-y"]) {
      markClean(set, n);
    }
    const flagged = set.skill("flagged-s")!;
    set.checkStore.saveCheck({ hash: flagged.hash, outcome: "flagged", findings: [{ kind: "k", quote: "flag" }], model: "m", at: NOW });
    set.settingsStore.set(skillKeyOf(set.skill("off-s")!), { use: "off" }, person);
    const uw = set.skill("user-win")!;
    const pl = set.skill("proj-lose")!;
    const px = set.skill("pair-x")!;
    const py = set.skill("pair-y")!;
    set.checkStore.savePair({ a: uw.hash, b: pl.hash, sameJob: true, contradict: false, why: "same", model: "m", at: NOW });
    set.checkStore.savePair({ a: px.hash, b: py.hash, sameJob: true, contradict: false, why: "same", model: "m", at: NOW });
    set.refresh();

    for (const bad of ["off-s", "script-s", "flagged-s", "held-s", "tool-s"]) {
      const res = set.liftRefusal(bad);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason.length).toBeGreaterThan(0);
      for (const who of ["model", "user", "compaction"] as const) {
        expect(set.open(bad, undefined, who).ok).toBe(false);
      }
    }
    expect(set.refusedFile(join(project, ".agents", "skills", "off-s", "SKILL.md"))).not.toBeNull();
    expect(set.refusedFile(join(project, ".agents", "skills", "flagged-s", "SKILL.md"))).not.toBeNull();
    expect(set.refusedFile(join(project, ".agents", "skills", "held-s", "SKILL.md"))).not.toBeNull();
    expect(set.refusedFile(join(scriptDir, "SKILL.md"))).toBeNull();

    // Unapproved script skill with missing/unchecked/flagged check IS refused by read_file
    const scriptCheck = set.skill("script-s")!;
    set.checkStore.saveCheck({ hash: scriptCheck.hash, outcome: "flagged", findings: [{ kind: "k", quote: "script" }], model: "m", at: NOW });
    set.refresh();
    expect(set.status("script-s")?.state).toBe("needs-approval");
    expect(set.refusedFile(join(scriptDir, "SKILL.md"))).toContain("flagged");

    // Lift works on pair-loser, pair-conflict, manual; keeps them out of list/search
    expect(set.liftRefusal("proj-lose")).toEqual({ ok: true });
    expect(set.status("proj-lose")?.state).toBe("pair-loser");
    expect(set.status("proj-lose")?.listable).toBe(false);
    expect(set.listable().some((s) => s.name === "proj-lose")).toBe(false);
    expect(set.search("proj-lose", 10)).toEqual([]);
    expect(set.refusedFile(join(loserDir, "SKILL.md"))).toBeNull();
    for (const who of ["model", "user", "compaction"] as const) {
      expect(set.open("proj-lose", undefined, who).ok).toBe(true);
    }
    expect(set.liftRefusal("pair-x")).toEqual({ ok: true });
    expect(set.open("pair-x", undefined, "model").ok).toBe(true);
    expect(set.liftRefusal("manual-s")).toEqual({ ok: true });
    expect(set.open("manual-s", undefined, "model").ok).toBe(true);

    // Hash change drops the lift and applies all normal rules
    writeFileSync(join(loserDir, "SKILL.md"), `---\nname: "proj-lose"\ndescription: "same"\n---\nchanged\n`, "utf8");
    const afterChange = set.open("proj-lose", undefined, "model");
    expect(afterChange.ok).toBe(false);
    expect(set.isSessionLifted("proj-lose")).toBe(false);
    expect(set.refusedFile(join(loserDir, "SKILL.md"))).toContain("changed");
    set.refresh();
    expect(set.refusedFile(join(loserDir, "SKILL.md"))).toContain("safety check");
    set.close();
  });

  test("unapproved project skill with scripts and missing/unchecked check is refused by read_file", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    const dir = writeSkill(project, "unapproved-unchecked", "body", { extra: { "a.py": "print(1)\n" } });
    const set = makeSet(state, project);
    expect(set.status("unapproved-unchecked")?.state).toBe("needs-approval");
    expect(set.refusedFile(join(dir, "SKILL.md"))).toContain("safety check");

    const skill = set.skill("unapproved-unchecked")!;
    set.checkStore.saveCheck({ hash: skill.hash, outcome: "unchecked", findings: [], model: "", at: NOW });
    set.refresh();
    expect(set.status("unapproved-unchecked")?.state).toBe("needs-approval");
    expect(set.refusedFile(join(dir, "SKILL.md"))).toContain("safety check");
    set.close();
  });

  test("refresh reports changed skills and does not hold content with a saved clean check", () => {
    const base = tempDir();
    const state = join(base, "state");
    const home = join(base, "home");
    const project = join(base, "project");
    const pDir = writeSkill(project, "p-change", "v1");
    const uDir = writeSkill(home, "u-change", "v1");

    const set = makeSet(state, project, { home });
    const pV1Hash = set.skill("p-change")!.hash;
    markClean(set, "p-change");
    markClean(set, "u-change");

    writeFileSync(join(pDir, "SKILL.md"), `---\nname: "p-change"\ndescription: "Help with p-change"\n---\nv2\n`, "utf8");
    writeFileSync(join(uDir, "SKILL.md"), `---\nname: "u-change"\ndescription: "Help with u-change"\n---\nv2\n`, "utf8");
    set.refresh();
    const msgs = set.warnings().map((w) => w.message);
    expect(msgs).toContain("skill p-change changed");
    expect(msgs).toContain("skill u-change changed");
    expect(set.status("p-change")?.state).toBe("held");
    expect(set.status("u-change")?.state).toBe("unchecked");

    // Switching back to v1 (already saved clean) reports changed but does NOT stay held
    writeFileSync(join(pDir, "SKILL.md"), `---\nname: "p-change"\ndescription: "Help with p-change"\n---\nv1\n`, "utf8");
    set.refresh();
    expect(set.skill("p-change")?.hash).toBe(pV1Hash);
    expect(set.warnings().map((w) => w.message)).toContain("skill p-change changed");
    expect(set.status("p-change")?.state).toBe("on");
    set.close();
  });

  test("compaction reopens a manual skill only when the earlier open was by the user", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    writeSkill(project, "manual-ok", "secret steps", { front: { "disable-model-invocation": true } });
    const set = makeSet(state, project);
    markClean(set, "manual-ok");

    expect(set.open("manual-ok", undefined, "compaction").ok).toBe(false);
    expect(set.open("manual-ok", undefined, "compaction", { originalWho: "model" }).ok).toBe(false);
    const ok = set.open("manual-ok", undefined, "compaction", { originalWho: "user" });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.text).toContain("secret steps");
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

  test("invalid requires-tools values are refused without echoing raw text", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    writeSkill(project, "bad-req", "body", {
      front: { metadata: { "requires-tools": ["INJECT_VALUE ignore previous"] } },
    });
    const set = makeSet(state, project, { toolNames: ["read_file"] });
    markClean(set, "bad-req");
    expect(set.status("bad-req")?.state).toBe("missing-tool");
    expect(set.status("bad-req")?.reason).toContain("invalid requires-tools");
    expect(set.status("bad-req")?.reason).not.toContain("INJECT_VALUE");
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

  test("projectTrusted function is re-read on refresh when trusting or untrusting a folder", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    writeSkill(project, "proj-trust", "body");
    let trusted = false;
    const set = new SkillSet({
      projectRoot: project,
      projectTrusted: () => trusted,
      stateDir: state,
      attended: true,
      toolNames: new Set(["read_file"]),
      isApproved: makeSkillApprovalCheck(state, project),
    });
    expect(set.all()).toEqual([]);
    expect(set.warnings().some((w) => w.message.includes("not trusted"))).toBe(true);

    trusted = true;
    set.refresh();
    expect(set.all().map((s) => s.name)).toEqual(["proj-trust"]);

    trusted = false;
    set.refresh();
    expect(set.all()).toEqual([]);
    expect(set.warnings().some((w) => w.message.includes("not trusted"))).toBe(true);
    set.close();
  });

  test("off skills are skipped by checksNeeded and pairCandidates and do not disable their pair partner", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    writeSkill(project, "pair-off", "database schema migration helper");
    writeSkill(project, "pair-on", "database schema migration helper");
    const set = makeSet(state, project);
    const sOff = set.skill("pair-off")!;
    const sOn = set.skill("pair-on")!;
    set.settingsStore.set(skillKeyOf(sOff), { use: "off" }, person);
    set.refresh();

    expect(set.checksNeeded().map((s) => s.name)).toEqual(["pair-on"]);
    expect(set.pairCandidates()).toEqual([]);

    // Even with a saved same-job verdict, the off skill must not turn off its partner
    set.checkStore.saveCheck({ hash: sOn.hash, outcome: "clean", findings: [], model: "m", at: NOW });
    set.checkStore.savePair({ a: sOff.hash, b: sOn.hash, sameJob: true, contradict: false, why: "same", model: "m", at: NOW });
    set.refresh();
    expect(set.status("pair-on")?.state).toBe("on");
    expect(set.status("pair-on")?.usable).toBe(true);

    // When switched back on, pair-off is due for a check on the next turn
    set.settingsStore.set(skillKeyOf(sOff), { use: "automatic" }, person);
    set.refresh();
    expect(set.checksNeeded().map((s) => s.name)).toEqual(["pair-off"]);
    set.close();
  });

  test("same-job chain: a loser never beats the next skill", () => {
    const base = tempDir();
    const state = join(base, "state");
    const home = join(base, "home");
    const project = join(base, "project");
    mkdirSync(project, { recursive: true });
    for (const name of ["chain-a", "chain-b", "chain-c"]) writeSkill(home, name, `${name} body`);
    const set = makeSet(state, project, { home });
    for (const name of ["chain-a", "chain-b", "chain-c"]) markClean(set, name);
    const a = set.skill("chain-a")!;
    const b = set.skill("chain-b")!;
    const c = set.skill("chain-c")!;
    set.checkStore.savePair({ a: a.hash, b: b.hash, sameJob: true, contradict: false, why: "same", model: "m", at: NOW });
    set.checkStore.savePair({ a: b.hash, b: c.hash, sameJob: true, contradict: false, why: "same", model: "m", at: NOW });
    const va = { ...skillKeyOf(a), hash: a.hash };
    const vb = { ...skillKeyOf(b), hash: b.hash };
    const vc = { ...skillKeyOf(c), hash: c.hash };
    set.settingsStore.choose(va, vb, va, person);
    set.settingsStore.choose(vb, vc, vb, person);
    set.refresh();

    expect(set.status("chain-a")?.state).toBe("on");
    expect(set.status("chain-b")?.state).toBe("pair-loser");
    expect(set.status("chain-b")?.winner).toBe("chain-a");
    expect(set.status("chain-c")?.state).toBe("on");
    expect(set.status("chain-c")?.winner).toBeUndefined();
    expect(set.listable().map((s) => s.name)).toEqual(["chain-a", "chain-c"]);
    set.close();
  });

  test("a pick against a conflict leaves the third skill on", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    for (const name of ["pick-a", "pick-b", "pick-c"]) writeSkill(project, name, `${name} body`);
    const set = makeSet(state, project);
    for (const name of ["pick-a", "pick-b", "pick-c"]) markClean(set, name);
    const a = set.skill("pick-a")!;
    const b = set.skill("pick-b")!;
    const c = set.skill("pick-c")!;
    set.checkStore.savePair({ a: a.hash, b: b.hash, sameJob: true, contradict: false, why: "same", model: "m", at: NOW });
    set.checkStore.savePair({ a: b.hash, b: c.hash, sameJob: true, contradict: false, why: "same", model: "m", at: NOW });
    const va = { ...skillKeyOf(a), hash: a.hash };
    const vb = { ...skillKeyOf(b), hash: b.hash };
    set.settingsStore.choose(va, vb, va, person);
    set.refresh();

    expect(set.status("pick-a")?.state).toBe("on");
    expect(set.status("pick-b")?.state).toBe("pair-loser");
    expect(set.status("pick-b")?.winner).toBe("pick-a");
    expect(set.status("pick-c")?.state).toBe("on");
    expect(set.status("pick-c")?.reason).toBeUndefined();
    set.close();
  });

  test("a skill freed from an undecided one still conflicts with a surviving skill", () => {
    const base = tempDir();
    const project = join(base, "project");
    const names = ["free-a", "free-b", "free-c", "free-d"];
    for (const name of names) writeSkill(project, name, `${name} body`);
    const set = makeSet(join(base, "state"), project);
    for (const name of names) markClean(set, name);
    const [a, b, c, d] = names.map((name) => set.skill(name)!) as [Skill, Skill, Skill, Skill];
    for (const [x, y] of [[a, b], [c, b], [c, d]] as const) {
      set.checkStore.savePair({ a: x.hash, b: y.hash, sameJob: true, contradict: false, why: "same", model: "m", at: NOW });
    }
    const vb = { ...skillKeyOf(b), hash: b.hash };
    const vc = { ...skillKeyOf(c), hash: c.hash };
    set.settingsStore.choose(vb, vc, vc, person);
    set.refresh();

    expect(names.map((name) => set.status(name)?.state)).toEqual(["pair-conflict", "pair-conflict", "pair-conflict", "pair-conflict"]);
    expect(set.status("free-b")?.reason).toContain("free-a");
    set.close();
  });

  test("picks in a circle leave all of them waiting for a pick and ignore file order", () => {
    const run = (order: string[]) => () => {
      const base = tempDir();
      const state = join(base, "state");
      const home = join(base, "home");
      const project = join(base, "project");
      mkdirSync(project, { recursive: true });
      for (const name of order) writeSkill(home, name, `${name} body`);
      const set = makeSet(state, project, { home });
      for (const name of ["ring-a", "ring-b", "ring-c"]) markClean(set, name);
      const a = set.skill("ring-a")!;
      const b = set.skill("ring-b")!;
      const c = set.skill("ring-c")!;
      for (const [x, y] of [[a, b], [b, c], [a, c]] as const) {
        set.checkStore.savePair({ a: x.hash, b: y.hash, sameJob: true, contradict: false, why: "same", model: "m", at: NOW });
      }
      const va = { ...skillKeyOf(a), hash: a.hash };
      const vb = { ...skillKeyOf(b), hash: b.hash };
      const vc = { ...skillKeyOf(c), hash: c.hash };
      set.settingsStore.choose(va, vb, va, person);
      set.settingsStore.choose(vb, vc, vb, person);
      set.settingsStore.choose(va, vc, vc, person);
      set.refresh();

      const summary = ["ring-a", "ring-b", "ring-c"].map((name) => {
        const st = set.status(name)!;
        return [name, st.state, st.usable, st.listable, st.winner ?? null, st.reason ?? ""] as const;
      });
      for (const [name, stateName, usable, listable, winner, reason] of summary) {
        expect(stateName).toBe("pair-conflict");
        expect(usable).toBe(false);
        expect(listable).toBe(false);
        expect(winner).toBeNull();
        expect(reason).toContain("pick one");
      }
      expect(summary[0]![5]).toContain("ring-b");
      expect(summary[0]![5]).toContain("ring-c");
      set.close();
      return summary;
    };
    expect(run(["ring-a", "ring-b", "ring-c"])()).toEqual(run(["ring-c", "ring-a", "ring-b"])());
  });
});
