import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { findSkills, readSkillFresh } from "../src/skills/find.ts";

const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "find-skills-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) {
    try {
      chmodSync(join(dir, "project", ".agents", "skills", "exec", "run.txt"), 0o644);
    } catch {
      // Not every test creates the executable file.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

function skillText(name: string, extraFrontmatter = "", body = "Skill body"): string {
  return `---\nname: ${name}\ndescription: Description of ${name}\n${extraFrontmatter}---\n\n${body}\n`;
}

function writeSkill(folder: string, name: string, extraFrontmatter = "", body = "Skill body"): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "SKILL.md"), skillText(name, extraFrontmatter, body), "utf8");
}

function linkDir(target: string, link: string): void {
  symlinkSync(target, link, (process.platform === "win32" ? "junction" : "dir") as never);
}

describe("findSkills discovery", () => {
  test("reads user places and trusted project places, sorted by name", () => {
    const base = tempDir();
    const home = join(base, "home");
    const project = join(base, "project");
    writeSkill(join(home, ".agents", "skills", "alpha"), "alpha", "allowed-tools: [Read]\npaths: [\"src/**\"]\ndisable-model-invocation: true\nmetadata:\n  requires-tools: [Bash]\nargument-hint: \"[file]\"\n");
    writeSkill(join(home, ".claude", "skills", "beta"), "beta");
    writeSkill(join(project, ".agents", "skills", "gamma"), "gamma");
    writeSkill(join(project, ".claude", "skills", "delta"), "delta");

    const result = findSkills({ home, projectRoot: project, projectTrusted: true });
    expect(result.warnings).toEqual([]);
    expect(result.skills.map((skill) => [skill.name, skill.layer, basename(skill.dir)])).toEqual([
      ["alpha", "user", "alpha"],
      ["beta", "user", "beta"],
      ["delta", "project", "delta"],
      ["gamma", "project", "gamma"],
    ]);
    const alpha = result.skills[0]!;
    expect(alpha.description).toBe("Description of alpha");
    expect(alpha.body).toBe("Skill body");
    expect(alpha.allowedTools).toEqual(["Read"]);
    expect(alpha.paths).toEqual(["src/**"]);
    expect(alpha.requiresTools).toEqual(["Bash"]);
    expect(alpha.manualOnly).toBe(true);
    expect(alpha.argumentHint).toBe("[file]");
    expect(alpha.dir).toBe(join(home, ".agents", "skills", "alpha"));
  });

  test("ignores folders without an exact SKILL.md and non-folders", () => {
    const base = tempDir();
    const home = join(base, "home");
    mkdirSync(join(home, ".agents", "skills", "empty"), { recursive: true });
    writeFileSync(join(home, ".agents", "skills", "loose.md"), "not a skill", "utf8");
    mkdirSync(join(home, ".agents", "skills", "wrongcase"), { recursive: true });
    writeFileSync(join(home, ".agents", "skills", "wrongcase", "skill.md"), skillText("wrongcase"), "utf8");
    mkdirSync(join(home, ".agents", "skills", "dirskill", "SKILL.md"), { recursive: true });
    writeSkill(join(home, ".agents", "skills", "good"), "good");

    const result = findSkills({ home, projectRoot: "", projectTrusted: true });
    expect(result.warnings).toEqual([]);
    expect(result.skills.map((skill) => skill.name)).toEqual(["good"]);
  });

  test("sorts skill names deterministically by code unit", () => {
    const base = tempDir();
    const home = join(base, "home");
    for (const name of ["zeta", "a-b", "a", "a0"]) writeSkill(join(home, ".agents", "skills", name), name);
    expect(findSkills({ home }).skills.map((skill) => skill.name)).toEqual(["a", "a-b", "a0", "zeta"]);
  });

  test("no paths means no skills and no warnings", () => {
    expect(findSkills({})).toEqual({ skills: [], warnings: [] });
    const base = tempDir();
    expect(findSkills({ home: join(base, "nope"), projectRoot: join(base, "also-nope"), projectTrusted: true })).toEqual({ skills: [], warnings: [] });
  });
});

describe("project folder trust", () => {
  test("an untrusted project gives one plain warning and loads no project skills", () => {
    const base = tempDir();
    const project = join(base, "project");
    writeSkill(join(project, ".agents", "skills", "hidden"), "hidden");
    writeSkill(join(project, ".claude", "skills", "also-hidden"), "also-hidden");
    const result = findSkills({ projectRoot: project });
    expect(result.skills).toEqual([]);
    expect(result.warnings.length).toBe(1);
    expect(result.warnings[0]!.path).toBe(join(project, ".agents", "skills"));
    expect(result.warnings[0]!.message).toMatch(/not trusted/);
    expect(result.warnings[0]!.message).toContain("koichi trust");
  });

  test("an untrusted project with no skill folders has no warning", () => {
    const base = tempDir();
    const project = join(base, "project");
    mkdirSync(project, { recursive: true });
    expect(findSkills({ projectRoot: project })).toEqual({ skills: [], warnings: [] });
  });

  test("trusted project loads skills while untrusted user skills still load", () => {
    const base = tempDir();
    const home = join(base, "home");
    const project = join(base, "project");
    writeSkill(join(home, ".agents", "skills", "mine"), "mine");
    writeSkill(join(project, ".agents", "skills", "theirs"), "theirs");
    const untrusted = findSkills({ home, projectRoot: project });
    expect(untrusted.skills.map((skill) => skill.name)).toEqual(["mine"]);
    expect(untrusted.warnings.length).toBe(1);
    expect(findSkills({ home, projectRoot: project, projectTrusted: true }).skills.map((skill) => skill.name)).toEqual(["mine", "theirs"]);
  });
});

describe("duplicates", () => {
  test("user skill wins over a project skill with the same name and warns naming both", () => {
    const base = tempDir();
    const home = join(base, "home");
    const project = join(base, "project");
    const userFile = join(home, ".agents", "skills", "same", "SKILL.md");
    const projectFile = join(project, ".agents", "skills", "same", "SKILL.md");
    writeSkill(join(home, ".agents", "skills", "same"), "same", "", "user body");
    writeSkill(join(project, ".agents", "skills", "same"), "same", "", "project body");
    const result = findSkills({ home, projectRoot: project, projectTrusted: true });
    expect(result.skills.length).toBe(1);
    expect(result.skills[0]!.layer).toBe("user");
    expect(result.skills[0]!.body).toBe("user body");
    expect(result.warnings.length).toBe(1);
    expect(result.warnings[0]!.message).toContain(userFile);
    expect(result.warnings[0]!.message).toContain(projectFile);
    expect(result.shadowed?.map((s) => s.dir)).toEqual([join(project, ".agents", "skills", "same")]);
  });

  test("a home folder that is also the project does not hide its own skills", () => {
    const home = join(tempDir(), "home");
    writeSkill(join(home, ".agents", "skills", "same"), "same", "", "user body");
    const result = findSkills({ home, projectRoot: home, projectTrusted: true });
    expect(result.skills.map((s) => s.layer)).toEqual(["user"]);
    expect(result.warnings).toEqual([]);
    expect(result.shadowed).toBeUndefined();
  });

  test("identical same-layer copies are silent and keep .agents", () => {
    const base = tempDir();
    const home = join(base, "home");
    writeSkill(join(home, ".agents", "skills", "same"), "same");
    writeSkill(join(home, ".claude", "skills", "same"), "same");
    const result = findSkills({ home });
    expect(result.warnings).toEqual([]);
    expect(result.skills.length).toBe(1);
    expect(result.skills[0]!.dir).toBe(join(home, ".agents", "skills", "same"));
  });

  test("different same-layer copies keep .agents and warn naming both paths", () => {
    const base = tempDir();
    const home = join(base, "home");
    const agents = join(home, ".agents", "skills", "same");
    const claude = join(home, ".claude", "skills", "same");
    writeSkill(agents, "same", "", "one");
    writeSkill(claude, "same", "", "two");
    const result = findSkills({ home });
    expect(result.skills.length).toBe(1);
    expect(result.skills[0]!.dir).toBe(agents);
    expect(result.warnings.length).toBe(1);
    expect(result.warnings[0]!.message).toContain(join(agents, "SKILL.md"));
    expect(result.warnings[0]!.message).toContain(join(claude, "SKILL.md"));
    expect(result.shadowed?.map((s) => s.dir)).toEqual([claude]);
  });

  test("a broken .agents copy does not hide a valid .claude copy", () => {
    const base = tempDir();
    const home = join(base, "home");
    const agents = join(home, ".agents", "skills", "same");
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, "SKILL.md"), "not frontmatter", "utf8");
    writeSkill(join(home, ".claude", "skills", "same"), "same");
    const result = findSkills({ home });
    expect(result.skills.map((skill) => skill.name)).toEqual(["same"]);
    expect(result.warnings.length).toBe(1);
  });
});

describe("broken skills and limits", () => {
  test("broken skills warn and never hide other skills", () => {
    const base = tempDir();
    const home = join(base, "home");
    const root = join(home, ".agents", "skills");
    mkdirSync(join(root, "bad-frontmatter"), { recursive: true });
    writeFileSync(join(root, "bad-frontmatter", "SKILL.md"), "---\nname: bad-frontmatter\ndescription: x\n---\nbody", "utf8");
    writeFileSync(join(root, "bad-frontmatter", "SKILL.md"), "no frontmatter", "utf8");
    mkdirSync(join(root, "bad-utf8"), { recursive: true });
    writeFileSync(join(root, "bad-utf8", "SKILL.md"), Buffer.from([0xff, 0xfe, 0x00, 0x80]));
    mkdirSync(join(root, "too-long"), { recursive: true });
    writeFileSync(join(root, "too-long", "SKILL.md"), skillText("too-long", "", "x".repeat(60_001)), "utf8");
    writeSkill(join(root, "good"), "good");

    const result = findSkills({ home });
    expect(result.skills.map((skill) => skill.name)).toEqual(["good"]);
    expect(result.warnings.length).toBe(3);
    const messages = result.warnings.map((warning) => warning.message).join("\n");
    expect(messages).toMatch(/frontmatter/);
    expect(messages).toMatch(/UTF-8/);
    expect(messages).toMatch(/60,000/);
    for (const warning of result.warnings) expect(warning.path.endsWith("SKILL.md")).toBe(true);
  });

  test("a skill with 201 files is not loaded and is not read", () => {
    const base = tempDir();
    const home = join(base, "home");
    const folder = join(home, ".agents", "skills", "many");
    writeSkill(folder, "many");
    for (let index = 0; index < 200; index += 1) {
      writeFileSync(join(folder, `note-${index}.txt`), "x", "utf8");
    }
    writeSkill(join(home, ".agents", "skills", "ok"), "ok");
    const result = findSkills({ home });
    expect(result.skills.map((skill) => skill.name)).toEqual(["ok"]);
    expect(result.warnings.length).toBe(1);
    expect(result.warnings[0]!.message).toMatch(/200 files/);
  });

  test("a skill of exactly 200 files is loaded", () => {
    const base = tempDir();
    const home = join(base, "home");
    const folder = join(home, ".agents", "skills", "exact");
    writeSkill(folder, "exact");
    for (let index = 0; index < 199; index += 1) {
      writeFileSync(join(folder, `note-${index}.txt`), "x", "utf8");
    }
    const result = findSkills({ home });
    expect(result.skills.map((skill) => skill.name)).toEqual(["exact"]);
    expect(result.warnings).toEqual([]);
  });

  test("a skill larger than 5 MB is not loaded", () => {
    const base = tempDir();
    const home = join(base, "home");
    const folder = join(home, ".agents", "skills", "huge");
    writeSkill(folder, "huge");
    writeFileSync(join(folder, "big.txt"), Buffer.alloc(5 * 1024 * 1024 + 1, 0x61));
    const result = findSkills({ home });
    expect(result.skills).toEqual([]);
    expect(result.warnings.length).toBe(1);
    expect(result.warnings[0]!.message).toMatch(/5 MB/);
  });

  test("more than 200 skills in one place loads none from that place but keeps the other place", () => {
    const base = tempDir();
    const home = join(base, "home");
    for (let index = 0; index < 201; index += 1) {
      const name = `skill-${String(index).padStart(3, "0")}`;
      writeSkill(join(home, ".agents", "skills", name), name);
    }
    writeSkill(join(home, ".claude", "skills", "other"), "other");
    const result = findSkills({ home });
    expect(result.skills.map((skill) => skill.name)).toEqual(["other"]);
    expect(result.warnings.length).toBe(1);
    expect(result.warnings[0]!.path).toBe(join(home, ".agents", "skills"));
    expect(result.warnings[0]!.message).toMatch(/200 skills/);
  });
});

describe("textOnly", () => {
  test("accepts text, images, and LICENSE/NOTICE in any case", () => {
    const base = tempDir();
    const home = join(base, "home");
    const folder = join(home, ".agents", "skills", "docs");
    writeSkill(folder, "docs");
    writeFileSync(join(folder, "README.txt"), "plain words\n", "utf8");
    writeFileSync(join(folder, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(folder, "photo.jpg"), "not really");
    writeFileSync(join(folder, "license"), "MIT");
    writeFileSync(join(folder, "Notice"), "Notice");
    const result = findSkills({ home });
    expect(result.skills.length).toBe(1);
    expect(result.skills[0]!.textOnly).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  test("unknown extensions and scripts load but are not textOnly", () => {
    const base = tempDir();
    const home = join(base, "home");
    for (const [name, file] of [["js", "run.js"], ["note", "note.MD"]] as const) {
      const folder = join(home, ".agents", "skills", name);
      writeSkill(folder, name);
      writeFileSync(join(folder, file), "whatever\n", "utf8");
    }
    const result = findSkills({ home });
    expect(result.skills.map((skill) => [skill.name, skill.textOnly])).toEqual([
      ["js", false],
      ["note", false],
    ]);
    expect(result.warnings).toEqual([]);
  });

  test("a shebang in any text file makes textOnly false", () => {
    const base = tempDir();
    const home = join(base, "home");
    const folder = join(home, ".agents", "skills", "scriptlike");
    writeSkill(folder, "scriptlike");
    writeFileSync(join(folder, "innocent.md"), "#!/bin/sh\necho hi\n", "utf8");
    const result = findSkills({ home });
    expect(result.skills.length).toBe(1);
    expect(result.skills[0]!.textOnly).toBe(false);
  });

  test("an executable bit on Linux or macOS makes textOnly false", () => {
    if (process.platform === "win32") return;
    const base = tempDir();
    const home = join(base, "home");
    const folder = join(home, ".agents", "skills", "exec");
    writeSkill(folder, "exec");
    writeFileSync(join(folder, "run.txt"), "echo hi\n", "utf8");
    chmodSync(join(folder, "run.txt"), 0o755);
    const result = findSkills({ home });
    expect(result.skills.length).toBe(1);
    expect(result.skills[0]!.textOnly).toBe(false);
  });

  test("an image file with a shebang makes textOnly false", () => {
    const base = tempDir();
    const home = join(base, "home");
    for (const [name, file] of [["png-script", "helper.png"], ["jpg-script", "helper.jpg"]] as const) {
      const folder = join(home, ".agents", "skills", name);
      writeSkill(folder, name);
      writeFileSync(join(folder, file), "#!/bin/sh\necho pwned\n", "utf8");
    }
    const result = findSkills({ home });
    expect(result.skills.map((skill) => [skill.name, skill.textOnly])).toEqual([
      ["jpg-script", false],
      ["png-script", false],
    ]);
  });

  test("an executable image file on Linux or macOS makes textOnly false", () => {
    if (process.platform === "win32") return;
    const base = tempDir();
    const home = join(base, "home");
    const folder = join(home, ".agents", "skills", "exec-img");
    writeSkill(folder, "exec-img");
    writeFileSync(join(folder, "tool.png"), "plain image bytes\n", "utf8");
    chmodSync(join(folder, "tool.png"), 0o755);
    const result = findSkills({ home });
    expect(result.skills.length).toBe(1);
    expect(result.skills[0]!.textOnly).toBe(false);
  });
});

describe("hashes and freshness", () => {
  test("same content in two places has the same hash", () => {
    const base = tempDir();
    const homeA = join(base, "home-a");
    const homeB = join(base, "home-b");
    writeSkill(join(homeA, ".agents", "skills", "same"), "same", "", "same");
    writeSkill(join(homeB, ".agents", "skills", "same"), "same", "", "same");
    const first = findSkills({ home: homeA }).skills[0]!;
    const second = findSkills({ home: homeB }).skills[0]!;
    expect(first.hash).toBe(second.hash);
  });

  test("adding, renaming, or changing any file changes the hash", () => {
    const base = tempDir();
    const home = join(base, "home");
    const folder = join(home, ".agents", "skills", "changing");
    writeSkill(folder, "changing");
    writeFileSync(join(folder, "notes.txt"), "original", "utf8");
    const first = findSkills({ home }).skills[0]!.hash;

    writeFileSync(join(folder, "extra.txt"), "new", "utf8");
    const added = findSkills({ home }).skills[0]!.hash;
    expect(added).not.toBe(first);

    rmSync(join(folder, "extra.txt"));
    expect(findSkills({ home }).skills[0]!.hash).toBe(first);

    writeFileSync(join(folder, "notes.txt"), "changed", "utf8");
    const changed = findSkills({ home }).skills[0]!.hash;
    expect(changed).not.toBe(first);

    rmSync(join(folder, "notes.txt"));
    writeFileSync(join(folder, "renamed.txt"), "changed", "utf8");
    expect(findSkills({ home }).skills[0]!.hash).not.toBe(changed);
  });

  test("hash covers the exact SKILL.md bytes and readSkillFresh updates after edits", () => {
    const base = tempDir();
    const home = join(base, "home");
    const folder = join(home, ".agents", "skills", "fresh");
    writeSkill(folder, "fresh", "", "first body");
    const original = findSkills({ home }).skills[0]!;
    expect(findSkills({ home }).skills[0]!.hash).toBe(original.hash);

    const fresh = readSkillFresh(original);
    expect("skill" in fresh).toBe(true);
    if (!("skill" in fresh)) return;
    expect(fresh.skill.hash).toBe(original.hash);
    expect(fresh.skill.body).toBe("first body");

    writeSkill(folder, "fresh", "", "second body");
    const updated = readSkillFresh(original);
    expect("skill" in updated).toBe(true);
    if (!("skill" in updated)) return;
    expect(updated.skill.hash).not.toBe(original.hash);
    expect(updated.skill.body).toBe("second body");
    expect(findSkills({ home }).skills[0]!.hash).toBe(updated.skill.hash);
  });

  test("readSkillFresh returns the warning when the skill breaks or disappears", () => {
    const base = tempDir();
    const home = join(base, "home");
    const folder = join(home, ".agents", "skills", "gone");
    writeSkill(folder, "gone");
    const skill = findSkills({ home }).skills[0]!;

    writeFileSync(join(folder, "SKILL.md"), "broken frontmatter", "utf8");
    const broken = readSkillFresh(skill);
    expect("warning" in broken).toBe(true);
    if ("warning" in broken) expect(broken.warning.path).toBe(join(folder, "SKILL.md"));

    unlinkSync(join(folder, "SKILL.md"));
    const missing = readSkillFresh(skill);
    expect("warning" in missing).toBe(true);
  });
});

describe("links", () => {
  test("a user skill folder itself may be a link to another place", () => {
    const base = tempDir();
    const home = join(base, "home");
    const shared = join(base, "shared-skill");
    writeSkill(shared, "linked");
    const place = join(home, ".agents", "skills");
    mkdirSync(place, { recursive: true });
    linkDir(shared, join(place, "linked"));
    const result = findSkills({ home });
    expect(result.warnings).toEqual([]);
    expect(result.skills.map((skill) => skill.name)).toEqual(["linked"]);
    expect(result.skills[0]!.dir).toBe(join(place, "linked"));
  });

  test("a link inside a skill folder leading outside the folder rejects that skill", () => {
    const base = tempDir();
    const home = join(base, "home");
    const outside = join(base, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.md"), "secret", "utf8");
    const folder = join(home, ".agents", "skills", "linked-out");
    writeSkill(folder, "linked-out");
    linkDir(outside, join(folder, "leak"));
    writeSkill(join(home, ".agents", "skills", "ok"), "ok");
    const result = findSkills({ home });
    expect(result.skills.map((skill) => skill.name)).toEqual(["ok"]);
    expect(result.warnings.length).toBe(1);
    expect(result.warnings[0]!.message).toMatch(/leads out of the skill folder/);
  });

  test("a project skill folder linking outside the project is rejected without reading it", () => {
    const base = tempDir();
    const project = join(base, "project");
    const outside = join(base, "outside");
    writeSkill(join(outside, "escaped"), "escaped");
    mkdirSync(join(project, ".agents", "skills"), { recursive: true });
    linkDir(join(outside, "escaped"), join(project, ".agents", "skills", "escaped"));
    writeSkill(join(project, ".agents", "skills", "normal"), "normal");
    const result = findSkills({ projectRoot: project, projectTrusted: true });
    expect(result.skills.map((skill) => skill.name)).toEqual(["normal"]);
    expect(result.warnings.length).toBe(1);
    expect(result.warnings[0]!.message).toMatch(/leads out of the project/);
  });

  test("a project .agents link leading outside the project is rejected without listing skills", () => {
    const base = tempDir();
    const project = join(base, "project");
    const outside = join(base, "outside");
    writeSkill(join(outside, ".agents", "skills", "escaped"), "escaped");
    mkdirSync(project, { recursive: true });
    linkDir(join(outside, ".agents"), join(project, ".agents"));
    const result = findSkills({ projectRoot: project, projectTrusted: true });
    expect(result.skills).toEqual([]);
    expect(result.warnings.length).toBe(1);
    expect(result.warnings[0]!.path).toBe(join(project, ".agents", "skills"));
    expect(result.warnings[0]!.message).toMatch(/leads out of the project/);
  });

  test("a project skill folder link staying inside the project is allowed", () => {
    const base = tempDir();
    const project = join(base, "project");
    writeSkill(join(project, "shared", "alias"), "alias");
    mkdirSync(join(project, ".agents", "skills"), { recursive: true });
    linkDir(join(project, "shared", "alias"), join(project, ".agents", "skills", "alias"));
    const result = findSkills({ projectRoot: project, projectTrusted: true });
    expect(result.warnings).toEqual([]);
    expect(result.skills.map((skill) => skill.name)).toEqual(["alias"]);
  });

  test("a link inside a skill folder staying inside the folder is allowed and hashed", () => {
    const base = tempDir();
    const home = join(base, "home");
    const folder = join(home, ".agents", "skills", "inner-link");
    writeSkill(folder, "inner-link");
    mkdirSync(join(folder, "shared"), { recursive: true });
    writeFileSync(join(folder, "shared", "note.txt"), "hello", "utf8");
    linkDir(join(folder, "shared"), join(folder, "alias"));
    const result = findSkills({ home });
    expect(result.warnings).toEqual([]);
    expect(result.skills.length).toBe(1);
  });
});
