import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSkillEvals, MAX_EVAL_CASES } from "../src/skills/test-cases.ts";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSkill(evalRaw: unknown, extra?: (dir: string) => void): string {
  const base = mkdtempSync(join(tmpdir(), "skill-evals-"));
  roots.push(base);
  const dir = join(base, "my-skill");
  mkdirSync(join(dir, "evals"), { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    "---\nname: my-skill\ndescription: Does a thing\n---\nBody.\n",
    "utf8",
  );
  writeFileSync(join(dir, "note.txt"), "inside", "utf8");
  if (evalRaw !== undefined) {
    writeFileSync(
      join(dir, "evals", "evals.json"),
      typeof evalRaw === "string" ? evalRaw : JSON.stringify(evalRaw),
      "utf8",
    );
  }
  extra?.(dir);
  return dir;
}

function validFile(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    skill_name: "my-skill",
    evals: [
      {
        id: "one",
        prompt: "Do the thing",
        expected_output: "The thing is done",
        files: ["note.txt"],
        expectations: ["The answer says it is done"],
      },
    ],
    ...overrides,
  };
}

function errorOf(dir: string): string {
  try {
    loadSkillEvals({ name: "my-skill", dir });
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  throw new Error("expected loadSkillEvals to fail");
}

describe("skill eval cases", () => {
  test("loads a valid file with relative files resolved inside the skill folder", () => {
    const dir = makeSkill(validFile());
    const loaded = loadSkillEvals({ name: "my-skill", dir });
    expect(loaded.skillName).toBe("my-skill");
    expect(loaded.cases).toHaveLength(1);
    expect(loaded.cases[0]!.id).toBe("one");
    expect(loaded.cases[0]!.files).toHaveLength(1);
    expect(loaded.cases[0]!.files[0]!.path).toBe("note.txt");
    expect(loaded.cases[0]!.files[0]!.sourcePath.endsWith("note.txt")).toBe(true);
    expect(loaded.cases[0]!.expectations).toEqual(["The answer says it is done"]);
  });

  test("allows an empty files list and no expectations", () => {
    const data = validFile();
    const item = (data.evals as Record<string, unknown>[])[0]!;
    item.files = [];
    item.expectations = [];
    const dir = makeSkill(data);
    const loaded = loadSkillEvals({ name: "my-skill", dir });
    expect(loaded.cases[0]!.files).toEqual([]);
    expect(loaded.cases[0]!.expectations).toEqual([]);
  });

  test("loads a case with no files field as having no files", () => {
    const data = validFile();
    delete (data.evals as Record<string, unknown>[])[0]!.files;
    const loaded = loadSkillEvals({ name: "my-skill", dir: makeSkill(data) });
    expect(loaded.cases).toHaveLength(1);
    expect(loaded.cases[0]!.files).toEqual([]);

    const notList = validFile();
    (notList.evals as Record<string, unknown>[])[0]!.files = "note.txt";
    expect(errorOf(makeSkill(notList))).toContain("files must be a list");
  });

  test("reports missing, invalid and wrongly shaped files clearly", () => {
    expect(errorOf(makeSkill(undefined))).toContain("missing evals/evals.json");
    expect(errorOf(makeSkill("not json"))).toContain("not valid JSON");
    expect(errorOf(makeSkill("[]"))).toContain("must hold one object");
    expect(errorOf(makeSkill(validFile({ skill_name: "other" })))).toContain('skill_name is "other"');
    expect(errorOf(makeSkill(validFile({ extra: true })))).toContain("unknown field extra");
    expect(errorOf(makeSkill({ evals: [] }))).toContain("missing skill_name");
    expect(errorOf(makeSkill(validFile({ evals: [] })))).toContain("at least one case");
    expect(errorOf(makeSkill(validFile({ evals: "no" })))).toContain("must be a list");
  });

  test("rejects unknown fields, bad prompts and duplicate ids", () => {
    const data = validFile();
    (data.evals as Record<string, unknown>[])[0]!.extra = 1;
    expect(errorOf(makeSkill(data))).toContain("unknown field extra");
    const missing = validFile();
    delete (missing.evals as Record<string, unknown>[])[0]!.prompt;
    expect(errorOf(makeSkill(missing))).toContain("missing prompt");
    const badPrompt = validFile();
    (badPrompt.evals as Record<string, unknown>[])[0]!.prompt = "  ";
    expect(errorOf(makeSkill(badPrompt))).toContain("prompt must be a non-empty string");
    const badExpectation = validFile();
    (badExpectation.evals as Record<string, unknown>[])[0]!.expectations = [""];
    expect(errorOf(makeSkill(badExpectation))).toContain("expectations[0] must be a non-empty string");
    const dup = validFile();
    const first = (dup.evals as Record<string, unknown>[])[0]!;
    dup.evals = [first, { ...first, prompt: "again" }];
    expect(errorOf(makeSkill(dup))).toContain('"one" is used more than once');
  });

  test("accepts integer ids, missing expectations, assertions, and empty cases only with expected output", () => {
    const data = validFile();
    const item = (data.evals as Record<string, unknown>[])[0]!;
    item.id = 7;
    delete item.expectations;
    const loaded = loadSkillEvals({ name: "my-skill", dir: makeSkill(data) });
    expect(loaded.cases[0]!.id).toBe("7");
    expect(loaded.cases[0]!.expectations).toEqual([]);
    expect(loaded.cases[0]!.expectedOutput).toBe("The thing is done");

    const alias = validFile();
    const aliasItem = (alias.evals as Record<string, unknown>[])[0]!;
    delete aliasItem.expectations;
    aliasItem.assertions = ["The answer says it is done"];
    const aliased = loadSkillEvals({ name: "my-skill", dir: makeSkill(alias) });
    expect(aliased.cases[0]!.expectations).toEqual(["The answer says it is done"]);

    const both = validFile();
    (both.evals as Record<string, unknown>[])[0]!.assertions = ["Also this"];
    expect(errorOf(makeSkill(both))).toContain("both expectations and assertions");

    const dup = validFile();
    const first = (dup.evals as Record<string, unknown>[])[0]!;
    dup.evals = [
      { ...first, id: 9, prompt: "first" },
      { ...first, id: "9", prompt: "second" },
    ];
    expect(errorOf(makeSkill(dup))).toContain('"9" is used more than once');

    const decimal = validFile();
    (decimal.evals as Record<string, unknown>[])[0]!.id = 1.5;
    expect(errorOf(makeSkill(decimal))).toContain("integer");

    const blank = validFile();
    const blankItem = (blank.evals as Record<string, unknown>[])[0]!;
    delete blankItem.expectations;
    blankItem.expected_output = "   ";
    expect(errorOf(makeSkill(blank))).toContain("expected_output is empty");
  });

  test("caps cases at 50", () => {
    const mk = (n: number) => ({
      id: `c${n}`,
      prompt: "p",
      expected_output: "e",
      files: [],
      expectations: ["x"],
    });
    const atCap = Array.from({ length: MAX_EVAL_CASES }, (_, i) => mk(i));
    expect(loadSkillEvals({ name: "my-skill", dir: makeSkill(validFile({ evals: atCap })) }).cases).toHaveLength(50);
    const over = Array.from({ length: MAX_EVAL_CASES + 1 }, (_, i) => mk(i));
    expect(errorOf(makeSkill(validFile({ evals: over })))).toContain("at most 50");
  });

  test("keeps files inside the skill folder", () => {
    const base = mkdtempSync(join(tmpdir(), "skill-evals-outside-"));
    roots.push(base);
    writeFileSync(join(base, "outside.txt"), "secret", "utf8");
    for (const badPath of ["../outside.txt", join(base, "outside.txt"), "missing.txt", "."]) {
      const data = validFile();
      (data.evals as Record<string, unknown>[])[0]!.files = [badPath];
      const msg = errorOf(makeSkill(data));
      expect(msg).toContain("not valid");
    }
    const dir = makeSkill(validFile());
    const data = validFile();
    (data.evals as Record<string, unknown>[])[0]!.files = ["evals"];
    writeFileSync(join(dir, "evals", "evals.json"), JSON.stringify(data), "utf8");
    expect(errorOf(dir)).toContain("not a regular file");
  });

  test("refuses evals/evals.json as a case file but allows other files under evals", () => {
    const bad = validFile();
    (bad.evals as Record<string, unknown>[])[0]!.files = ["evals/evals.json"];
    expect(errorOf(makeSkill(bad))).toContain("must not be evals/evals.json");

    const good = validFile();
    (good.evals as Record<string, unknown>[])[0]!.files = ["evals/fixtures/input.txt"];
    const dir = makeSkill(good, (d) => {
      mkdirSync(join(d, "evals", "fixtures"), { recursive: true });
      writeFileSync(join(d, "evals", "fixtures", "input.txt"), "fixture", "utf8");
    });
    const loaded = loadSkillEvals({ name: "my-skill", dir });
    expect(loaded.cases[0]!.files.map((f) => f.path)).toEqual(["evals/fixtures/input.txt"]);
  });

  test.if(process.platform === "win32")("refuses evals/evals.json listed with a different letter case on Windows", () => {
    const bad = validFile();
    (bad.evals as Record<string, unknown>[])[0]!.files = ["EVALS/Evals.JSON"];
    expect(errorOf(makeSkill(bad))).toContain("must not be evals/evals.json");
  });

  test.if(process.platform !== "win32")("rejects a symlinked eval file or case file that leaves the skill folder", () => {
    const base = mkdtempSync(join(tmpdir(), "skill-evals-link-"));
    roots.push(base);
    const outside = join(base, "outside.json");
    writeFileSync(outside, JSON.stringify(validFile()), "utf8");
    const linkedDir = makeSkill(undefined);
    rmSync(join(linkedDir, "evals"), { recursive: true, force: true });
    mkdirSync(join(linkedDir, "evals"), { recursive: true });
    symlinkSync(outside, join(linkedDir, "evals", "evals.json"));
    expect(errorOf(linkedDir)).toContain("leaves the skill folder");

    const dir = makeSkill(validFile());
    symlinkSync(outside, join(dir, "link.txt"));
    const data = validFile();
    (data.evals as Record<string, unknown>[])[0]!.files = ["link.txt"];
    writeFileSync(join(dir, "evals", "evals.json"), JSON.stringify(data), "utf8");
    expect(errorOf(dir)).toContain("leaves the skill folder");
  });
});
