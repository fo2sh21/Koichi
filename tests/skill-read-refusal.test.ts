import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/gateway.ts";
import { makeSkillApprovalCheck } from "../src/skills/skill-approval.ts";
import { SkillSet, skillKeyOf } from "../src/skills/skill-set.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { checkReadPath } from "../src/tools/read_file.ts";
import { searchCorpusTool } from "../src/tools/search_corpus.ts";
import { handleFilesRead } from "../src/daemon/files-read.ts";
import { openLog } from "../src/core/event-log.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const person = { clientId: "c1", name: "owner", kind: "human" as const, scopes: ["admin"] };
const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "skill-read-refusal-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSkill(base: string, name: string, body: string, extra?: Record<string, string>): string {
  const dir = join(base, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(`desc ${name}`)}\n---\n${body}\n`,
    "utf8",
  );
  for (const [rel, content] of Object.entries(extra ?? {})) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return dir;
}

describe("skill read refusal and extra home skill files", () => {
  test("checkReadPath refuses off, pair-loser, held, and flagged project SKILL.md including alternate spellings", async () => {
    const base = tempDir();
    const state = join(base, "state");
    const home = join(base, "home");
    const project = join(base, "project");
    mkdirSync(project, { recursive: true });

    const offDir = writeSkill(project, "off-s", "UNIQUE_OFF_LINE");
    const heldDir = writeSkill(project, "held-s", "UNIQUE_HELD_LINE");
    const flagDir = writeSkill(project, "flag-s", "UNIQUE_FLAG_LINE");
    const loserDir = writeSkill(project, "lose-s", "UNIQUE_LOSE_LINE");
    writeSkill(home, "win-s", "UNIQUE_WIN_LINE");
    const okDir = writeSkill(project, "ok-s", "UNIQUE_OK_LINE");

    const set = new SkillSet({
      home,
      projectRoot: project,
      projectTrusted: true,
      stateDir: state,
      attended: true,
      toolNames: new Set(["read_file", "skill"]),
      isApproved: makeSkillApprovalCheck(state, project),
    });
    for (const n of ["off-s", "lose-s", "win-s", "ok-s"]) {
      const sk = set.skill(n)!;
      set.checkStore.saveCheck({ hash: sk.hash, outcome: "clean", findings: [], model: "m", at: NOW });
    }
    const flag = set.skill("flag-s")!;
    set.checkStore.saveCheck({ hash: flag.hash, outcome: "flagged", findings: [{ kind: "k", quote: "UNIQUE_FLAG_LINE" }], model: "m", at: NOW });
    set.settingsStore.set(skillKeyOf(set.skill("off-s")!), { use: "off" }, person);
    set.checkStore.savePair({ a: set.skill("win-s")!.hash, b: set.skill("lose-s")!.hash, sameJob: true, contradict: false, why: "same", model: "m", at: NOW });
    set.refresh();

    const refusedSkillFile = (abs: string) => set.refusedFile(abs);
    const rOff = checkReadPath({ path: ".agents/skills/off-s/SKILL.md" }, project, { stateDir: state, refusedSkillFile });
    expect("reason" in rOff && rOff.reason.includes("turned off")).toBe(true);

    // Dot-dot spelling
    const rDotDot = checkReadPath({ path: ".agents/skills/ok-s/../held-s/SKILL.md" }, project, { stateDir: state, refusedSkillFile });
    expect("reason" in rDotDot && rDotDot.reason.includes("safety check")).toBe(true);

    const rFlag = checkReadPath({ path: ".agents/skills/flag-s/SKILL.md" }, project, { stateDir: state, refusedSkillFile });
    expect("reason" in rFlag && rFlag.reason.includes("flagged")).toBe(true);

    const rLose = checkReadPath({ path: ".agents/skills/lose-s/SKILL.md" }, project, { stateDir: state, refusedSkillFile });
    expect("reason" in rLose && rLose.reason.includes("win-s")).toBe(true);

    // Uppercase spelling on Windows
    if (process.platform === "win32") {
      const rUpper = checkReadPath({ path: ".AGENTS/SKILLS/OFF-S/skill.md" }, project, { stateDir: state, refusedSkillFile });
      expect("reason" in rUpper && rUpper.reason.includes("turned off")).toBe(true);
    }

    // Legitimate usable skill stays readable
    const rOk = checkReadPath({ path: ".agents/skills/ok-s/SKILL.md" }, project, { stateDir: state, refusedSkillFile });
    expect("abs" in rOk).toBe(true);

    // search_corpus must not show lines of refused SKILL.md files
    for (const token of ["UNIQUE_OFF_LINE", "UNIQUE_HELD_LINE", "UNIQUE_FLAG_LINE", "UNIQUE_LOSE_LINE"]) {
      const found = searchCorpusTool.run(
        { pattern: token },
        { projectRoot: project, stateDir: state, refusedSkillFile },
      ) as { matches: unknown[] };
      expect(found.matches).toEqual([]);
    }
    const okFound = searchCorpusTool.run(
      { pattern: "UNIQUE_OK_LINE" },
      { projectRoot: project, stateDir: state, refusedSkillFile },
    ) as { matches: { path: string }[] };
    expect(okFound.matches.length).toBe(1);

    // Direct search on a refused file is refused
    let directErr = "";
    try {
      searchCorpusTool.run(
        { pattern: "UNIQUE_OFF_LINE", path: ".agents/skills/off-s/SKILL.md" },
        { projectRoot: project, stateDir: state, refusedSkillFile },
      );
    } catch (e) {
      directErr = e instanceof Error ? e.message : String(e);
    }
    expect(directErr).toContain("turned off");

    // Daemon files-read.ts (the person's file viewer) stays allowed
    const db = openLog(":memory:");
    const viewer = await handleFilesRead(
      "files.read",
      { sessionId: "s1", path: ".agents/skills/off-s/SKILL.md" },
      { clientId: "c1", kind: "human", scopes: ["admin"] } as never,
      { db, stateDir: state, sessions: { get: () => ({ sessionId: "s1", projectRoot: project }) } } as never,
      {} as never,
    ) as { content: string };
    expect(viewer.content).toContain("UNIQUE_OFF_LINE");

    // Ensure outline/range read_file variant also enforces refusal through gateway check()
    const cgReg = defaultCatalog().forCodeGraph({ enabled: true, outlineFirstRead: true });
    const cgVerdict = check("read_file", { path: ".agents/skills/off-s/SKILL.md", start_line: 1, end_line: 5 }, {
      mode: "plan",
      projectRoot: project,
      stateDir: state,
      registry: cgReg,
      refusedSkillFile,
    });
    expect(cgVerdict.verdict).toBe("deny");
    expect(cgVerdict.reason).toContain("turned off");

    void offDir;
    void heldDir;
    void flagDir;
    void loserDir;
    void okDir;
    set.close();
  });

  test("read_file may read extra files inside a usable home skill, nothing else in home, and writes keep asking", () => {
    const base = tempDir();
    const state = join(base, "state");
    const home = join(base, "home");
    const project = join(base, "project");
    mkdirSync(project, { recursive: true });
    const extraDir = writeSkill(home, "home-ok", "home body", { "ref/guide.md": "EXTRA_GUIDE_TEXT\n" });
    const offHomeDir = writeSkill(home, "home-off", "off body", { "ref/nope.md": "NOPE\n" });
    const otherHome = join(home, "private.txt");
    writeFileSync(otherHome, "PRIVATE_HOME_TEXT\n", "utf8");

    const set = new SkillSet({
      home,
      projectRoot: project,
      projectTrusted: true,
      stateDir: state,
      attended: true,
      toolNames: new Set(["read_file", "write_file", "skill"]),
      isApproved: makeSkillApprovalCheck(state, project),
    });
    set.checkStore.saveCheck({ hash: set.skill("home-ok")!.hash, outcome: "clean", findings: [], model: "m", at: NOW });
    set.settingsStore.set(skillKeyOf(set.skill("home-off")!), { use: "off" }, person);
    set.refresh();

    const reg = defaultRegistry();
    const opts = {
      mode: "build" as const,
      projectRoot: project,
      stateDir: state,
      registry: reg,
      refusedSkillFile: (abs: string) => set.refusedFile(abs),
      allowedSkillRoots: set.allowedSkillRoots(),
    };

    const allowExtra = check("read_file", { path: join(extraDir, "ref", "guide.md") }, {
      ...opts,
      mode: "plan",
      planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
    });
    expect(allowExtra.verdict).toBe("allow");

    const otherHomeVerdict = check("read_file", { path: otherHome }, opts);
    expect(otherHomeVerdict.verdict).toBe("ask");
    expect("reason" in checkReadPath({ path: otherHome }, project, { stateDir: state, allowedSkillRoots: set.allowedSkillRoots() })).toBe(true);

    const offSkillVerdict = check("read_file", { path: join(offHomeDir, "ref", "nope.md") }, opts);
    expect(offSkillVerdict.verdict).toBe("ask");
    expect("reason" in checkReadPath({ path: join(offHomeDir, "ref", "nope.md") }, project, { stateDir: state, allowedSkillRoots: set.allowedSkillRoots() })).toBe(true);

    // Writes inside usable home skill folder MUST keep asking (unchanged from today)
    const writeAsk = check("write_file", { path: join(extraDir, "ref", "guide.md"), content: "overwrite" }, opts);
    expect(writeAsk.verdict).toBe("ask");
    set.close();
  });

  test("lifted user-layer pair-loser allows reading its own extra files; unlifted loser stays out", () => {
    const base = tempDir();
    const state = join(base, "state");
    const home = join(base, "home");
    const project = join(base, "project");
    mkdirSync(project, { recursive: true });
    const winDir = writeSkill(home, "win-u", "win", { "ref/a.md": "WIN_EXTRA\n" });
    const loseDir = writeSkill(home, "lose-u", "lose", { "ref/b.md": "LOSE_EXTRA\n" });
    const set = new SkillSet({
      home,
      projectRoot: project,
      projectTrusted: true,
      stateDir: state,
      attended: true,
      toolNames: new Set(["read_file", "skill"]),
      isApproved: makeSkillApprovalCheck(state, project),
    });
    const w = set.skill("win-u")!;
    const l = set.skill("lose-u")!;
    set.checkStore.saveCheck({ hash: w.hash, outcome: "clean", findings: [], model: "m", at: NOW });
    set.checkStore.saveCheck({ hash: l.hash, outcome: "clean", findings: [], model: "m", at: NOW });
    set.checkStore.savePair({ a: w.hash, b: l.hash, sameJob: true, contradict: false, why: "same", model: "m", at: NOW });
    set.settingsStore.choose(
      { ...skillKeyOf(w), hash: w.hash },
      { ...skillKeyOf(l), hash: l.hash },
      { ...skillKeyOf(w), hash: w.hash },
      person,
    );
    set.refresh();

    expect(set.status("lose-u")?.state).toBe("pair-loser");
    expect("reason" in checkReadPath({ path: join(loseDir, "ref", "b.md") }, project, { stateDir: state, allowedSkillRoots: set.allowedSkillRoots() })).toBe(true);
    expect("abs" in checkReadPath({ path: join(winDir, "ref", "a.md") }, project, { stateDir: state, allowedSkillRoots: set.allowedSkillRoots() })).toBe(true);

    expect(set.liftRefusal("lose-u")).toEqual({ ok: true });
    expect("abs" in checkReadPath({ path: join(loseDir, "ref", "b.md") }, project, { stateDir: state, allowedSkillRoots: set.allowedSkillRoots() })).toBe(true);
    set.close();
  });

  test("project skill hidden by a same-name user skill warns once and its SKILL.md is refused", () => {
    const base = tempDir();
    const state = join(base, "state");
    const home = join(base, "home");
    const project = join(base, "project");
    mkdirSync(project, { recursive: true });
    const userDir = writeSkill(home, "deploy", "USER_DEPLOY_BODY");
    const projectDir = writeSkill(project, "deploy", "PROJECT_DEPLOY_BODY");
    const userFile = join(userDir, "SKILL.md");
    const projectFile = join(projectDir, "SKILL.md");

    const set = new SkillSet({
      home,
      projectRoot: project,
      projectTrusted: true,
      stateDir: state,
      attended: true,
      toolNames: new Set(["read_file", "skill"]),
      isApproved: makeSkillApprovalCheck(state, project),
    });
    expect(set.all().map((s) => [s.name, s.layer])).toEqual([["deploy", "user"]]);
    const warnings = set.warnings();
    expect(warnings.length).toBe(1);
    expect(warnings[0]!.message).toContain(userFile);
    expect(warnings[0]!.message).toContain(projectFile);
    expect(set.refusedFile(projectFile)).toContain(userFile);
    expect(set.refusedFile(userFile)).toBeNull();

    const reg = defaultCatalog().withSkill(defaultRegistry(), true);
    const refused = check("read_file", { path: ".agents/skills/deploy/SKILL.md" }, {
      registry: reg,
      mode: "build",
      projectRoot: project,
      stateDir: state,
      refusedSkillFile: (abs) => set.refusedFile(abs),
      allowedSkillRoots: set.allowedSkillRoots(),
    });
    expect(refused.verdict).toBe("deny");
    expect(refused.reason).toContain(userFile);
    const userRead = checkReadPath({ path: userFile }, project, {
      stateDir: state,
      refusedSkillFile: (abs) => set.refusedFile(abs),
      allowedSkillRoots: set.allowedSkillRoots(),
    });
    expect("abs" in userRead).toBe(true);
    set.close();
  });

  test("different same-layer copies hide the second SKILL.md from reads and identical copies stay readable", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    const agentsDir = writeSkill(project, "dup", "AGENTS_COPY");
    const claudeDir = join(project, ".claude", "skills", "dup");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, "SKILL.md"),
      `---\nname: "dup"\ndescription: "desc dup"\n---\nCLAUDE_COPY\n`,
      "utf8",
    );
    const identicalAgents = writeSkill(project, "twice", "SAME_COPY");
    const identicalClaude = join(project, ".claude", "skills", "twice");
    mkdirSync(identicalClaude, { recursive: true });
    writeFileSync(
      join(identicalClaude, "SKILL.md"),
      `---\nname: "twice"\ndescription: "desc twice"\n---\nSAME_COPY\n`,
      "utf8",
    );

    const set = new SkillSet({
      projectRoot: project,
      projectTrusted: true,
      stateDir: state,
      attended: true,
      toolNames: new Set(["read_file", "skill"]),
      isApproved: makeSkillApprovalCheck(state, project),
    });
    for (const n of ["dup", "twice"]) {
      set.checkStore.saveCheck({ hash: set.skill(n)!.hash, outcome: "clean", findings: [], model: "m", at: NOW });
    }
    set.refresh();
    expect(set.warnings().filter((w) => w.message.includes('"dup"')).length).toBe(1);
    expect(set.warnings().some((w) => w.message.includes('"twice"'))).toBe(false);
    expect(set.refusedFile(join(claudeDir, "SKILL.md"))).toContain(join(agentsDir, "SKILL.md"));
    expect(set.refusedFile(join(agentsDir, "SKILL.md"))).toBeNull();
    expect(set.refusedFile(join(identicalAgents, "SKILL.md"))).toBeNull();
    expect(set.refusedFile(join(identicalClaude, "SKILL.md"))).toBeNull();

    const reg = defaultCatalog().withSkill(defaultRegistry(), true);
    const refused = check("read_file", { path: ".claude/skills/dup/SKILL.md" }, {
      registry: reg,
      mode: "build",
      projectRoot: project,
      stateDir: state,
      refusedSkillFile: (abs) => set.refusedFile(abs),
      allowedSkillRoots: set.allowedSkillRoots(),
    });
    expect(refused.verdict).toBe("deny");
    expect(refused.reason).toContain(join(agentsDir, "SKILL.md"));
    set.close();
  });
});
