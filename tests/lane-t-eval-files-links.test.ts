import { afterEach, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSkillEvals } from "../src/skills/test-cases.ts";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSkill(name: string, files: string[]): { dir: string; evalFile: string } {
  const base = mkdtempSync(join(tmpdir(), "lane-t-eval-files-"));
  roots.push(base);
  const dir = join(base, name);
  mkdirSync(join(dir, "evals"), { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Test skill\n---\nBody.\n`, "utf8");
  const evalFile = join(dir, "evals", "evals.json");
  writeFileSync(
    evalFile,
    JSON.stringify({
      skill_name: name,
      evals: [
        {
          id: "one",
          prompt: "Do the thing",
          expected_output: "THING_DONE",
          files,
          expectations: ["Says it is done"],
        },
      ],
    }),
    "utf8",
  );
  return { dir, evalFile };
}

describe("evals.json files reject hard links to evals.json", () => {
  test("refuses a root hard link and a nested hard link to evals.json", () => {
    const rootLink = makeSkill("root-link", ["fixture.txt"]);
    linkSync(rootLink.evalFile, join(rootLink.dir, "fixture.txt"));
    expect(() => loadSkillEvals({ name: "root-link", dir: rootLink.dir })).toThrow("must not be evals/evals.json");

    const nestedLink = makeSkill("nested-link", ["docs/fixture.txt"]);
    mkdirSync(join(nestedLink.dir, "docs"), { recursive: true });
    linkSync(nestedLink.evalFile, join(nestedLink.dir, "docs", "fixture.txt"));
    expect(() => loadSkillEvals({ name: "nested-link", dir: nestedLink.dir })).toThrow("must not be evals/evals.json");
  });

  test("still accepts normal files and hard links that have nothing to do with evals.json", () => {
    const skill = makeSkill("plain-files", ["note.txt", "a.txt", "b.txt", "evals/fixtures/input.txt"]);
    writeFileSync(join(skill.dir, "note.txt"), "note", "utf8");
    writeFileSync(join(skill.dir, "a.txt"), "shared", "utf8");
    linkSync(join(skill.dir, "a.txt"), join(skill.dir, "b.txt"));
    mkdirSync(join(skill.dir, "evals", "fixtures"), { recursive: true });
    writeFileSync(join(skill.dir, "evals", "fixtures", "input.txt"), "fixture", "utf8");

    const loaded = loadSkillEvals({ name: "plain-files", dir: skill.dir });
    expect(loaded.cases[0]!.files.map((f) => f.path)).toEqual(["note.txt", "a.txt", "b.txt", "evals/fixtures/input.txt"]);
  });
});
