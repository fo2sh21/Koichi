import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustFolder } from "../src/config/folder-trust.ts";
import { openLog } from "../src/core/event-log.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { runSkillsCommand, type SkillsIO } from "../src/runtime/skills-cmd.ts";
import { SkillCheckStore } from "../src/skills/check-store.ts";
import { findSkills } from "../src/skills/find.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const made: string[] = [];
let savedHome: string | undefined;
let daemon: Daemon;
let state: string;
let home: string;
let project: string;
let db: ReturnType<typeof openLog>;

afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "skills-pick-")));
  made.push(base);
  state = join(base, "state");
  home = join(base, "home");
  project = join(base, "project");
  mkdirSync(state, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  trustFolder(state, project);
  savedHome = process.env.KOICHI_SKILLS_HOME;
  process.env.KOICHI_SKILLS_HOME = home;
  db = openLog(":memory:");
  daemon = await startDaemon({ catalog: defaultCatalog(), stateDir: state, db, pollMs: 10 });
});

afterEach(async () => {
  await daemon.close();
  db.close();
  if (savedHome === undefined) delete process.env.KOICHI_SKILLS_HOME;
  else process.env.KOICHI_SKILLS_HOME = savedHome;
});

function writeSkill(base: string, name: string, body: string): void {
  const dir = join(base, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(`Help with ${name}`)}\n---\n${body}\n`, "utf8");
}

function hashOf(name: string): string {
  const found = findSkills({ home, projectRoot: project, projectTrusted: true });
  return found.skills.find((s) => s.name === name)!.hash;
}

function checkClean(name: string): void {
  new SkillCheckStore(state).saveCheck({ hash: hashOf(name), outcome: "clean", findings: [], model: "checker-model", at: NOW });
}

function pair(a: string, b: string): void {
  new SkillCheckStore(state).savePair({ a: hashOf(a), b: hashOf(b), sameJob: true, contradict: false, why: "both do one job", model: "checker-model", at: NOW });
}

function io(answer: boolean): { it: SkillsIO; text: () => string } {
  const out: string[] = [];
  return { it: { stdout: (s) => out.push(s), stderr: (s) => out.push(s), confirm: async () => answer }, text: () => out.join("") };
}

const run = (argv: string[], it: SkillsIO) => runSkillsCommand(argv, { stateDir: state, projectRoot: project, io: it });

function printedCommands(text: string): string[][] {
  return text
    .split("\n")
    .map((line) => /run: koichi (skills pick .*)$/.exec(line)?.[1])
    .filter((line): line is string => line !== undefined)
    .map((line) => line.split(/\s+/));
}

describe("printed pick command", () => {
  test("a printed pick command is accepted by the parser and resolves the pair", async () => {
    writeSkill(project, "fmt-a", "a body");
    writeSkill(project, "fmt-b", "b body");
    checkClean("fmt-a");
    checkClean("fmt-b");
    pair("fmt-a", "fmt-b");
    const before = io(false);
    expect((await run(["list"], before.it)).exitCode).toBe(0);
    const commands = printedCommands(before.text());
    expect(commands).toEqual([
      ["skills", "pick", "fmt-a", "fmt-b"],
      ["skills", "pick", "fmt-b", "fmt-a"],
    ]);
    const printed = commands[0]!;
    expect(printed.join(" ")).not.toContain('"');
    const applied = io(false);
    expect((await run([...printed.slice(1), "--state-dir", state, "--project-root", project], applied.it)).exitCode).toBe(0);
    expect(applied.text()).toContain("picked fmt-a over fmt-b");
    const after = io(false);
    await run(["list"], after.it);
    expect(after.text()).not.toContain("same-job pairs to pick");
  });

  test("a skill named over needs no quotes and each printed command picks the right winner", async () => {
    writeSkill(project, "alpha", "alpha body");
    writeSkill(project, "over", "named like the old word");
    checkClean("alpha");
    checkClean("over");
    pair("alpha", "over");
    const before = io(false);
    await run(["list"], before.it);
    const commands = printedCommands(before.text());
    expect(commands.map((c) => c.join(" ")).sort()).toEqual(["skills pick alpha over", "skills pick over alpha"]);
    for (const command of commands) expect(command.join(" ")).not.toContain('"');
    const winner = commands.find((c) => c[2] === "over")!;
    const applied = io(false);
    expect((await run([...winner.slice(1), "--state-dir", state, "--project-root", project], applied.it)).exitCode).toBe(0);
    expect(applied.text()).toContain("picked over over alpha");
    const after = io(false);
    await run(["list"], after.it);
    expect(after.text()).not.toContain("same-job pairs to pick");
  });

  test("equal names in user and project folders keep their layer clear and pick resolves the listed skill", async () => {
    writeSkill(home, "shared", "user body");
    writeSkill(home, "partner", "user partner");
    writeSkill(project, "shared", "project body with different words");
    checkClean("shared");
    checkClean("partner");
    pair("shared", "partner");
    const before = io(false);
    await run(["list"], before.it);
    expect(before.text()).toContain("[pair-conflict] shared (user)");
    expect(before.text()).not.toContain("shared (project)");
    const command = printedCommands(before.text()).find((c) => c[2] === "shared")!;
    expect(command).toEqual(["skills", "pick", "shared", "partner"]);
    const applied = io(false);
    expect((await run([...command.slice(1), "--state-dir", state, "--project-root", project], applied.it)).exitCode).toBe(0);
    expect(applied.text()).toContain("picked shared over partner");
    const after = io(false);
    await run(["list"], after.it);
    expect(after.text()).toContain("[on] shared (user)");
    expect(after.text()).toContain("[pair-loser] partner (user)");
  });
});
