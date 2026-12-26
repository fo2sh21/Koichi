import { describe, expect, test } from "bun:test";
import { SkillSearchIndex } from "../src/skills/index-search.ts";
import type { Skill } from "../src/skills/types.ts";

function makeSkill(name: string, description: string, body = "No extra details."): Skill {
  return {
    name,
    layer: "project",
    dir: `/tmp/${name}`,
    description,
    body,
    raw: `---\nname: ${name}\ndescription: ${description}\n---\n${body}`,
    hash: `hash-${name}`,
    textOnly: true,
    manualOnly: false,
    allowedTools: [],
    requiresTools: [],
    paths: [],
  };
}

const INVENTED: Skill[] = [
  makeSkill("json-format", "Reformat and validate JSON documents."),
  makeSkill("pretty-json", "Indent, validate and tidy JSON files."),
  makeSkill("sql-migrations", "Write PostgreSQL schema migration scripts and their rollback."),
  makeSkill("db-schema-change", "Create PostgreSQL database schema change scripts with migration safety."),
  makeSkill("image-resize", "Resize and crop PNG images for web pages."),
  makeSkill("thumbnail-maker", "Make small PNG thumbnails for web pages by cropping images."),
  makeSkill("git-commit-writer", "Draft clear git commit messages from staged diffs."),
  makeSkill("commit-message-helper", "Suggest git commit wording for changed files."),
  makeSkill("docker-logs", "Inspect running Docker containers and tail their logs."),
  makeSkill("markdown-toc", "Build a table of contents for long Markdown documents."),
  makeSkill("api-reference", "Summarize REST endpoints and write HTML API reference docs."),
  makeSkill("color-palette", "Pick accessible color palettes for charts and dashboards."),
];

const WANTED = [
  "json-format+pretty-json",
  "db-schema-change+sql-migrations",
  "image-resize+thumbnail-maker",
  "commit-message-helper+git-commit-writer",
];

describe("SkillSearchIndex", () => {
  test("weighs name over description over body", () => {
    const index = new SkillSearchIndex([
      makeSkill("body-hit", "does things", "mentions zephyr once"),
      makeSkill("desc-hit", "handles zephyr tasks", "plain words"),
      makeSkill("zephyr-tool", "does things", "plain words"),
    ]);
    const names = index.search("zephyr", 10).map((s) => s.name);
    expect(names).toEqual(["zephyr-tool", "desc-hit", "body-hit"]);
    index.close();
  });

  test("uses all words first and any word only when nothing matches all", () => {
    const index = new SkillSearchIndex([
      makeSkill("both-tools", "quasar zephyr helper"),
      makeSkill("one-tool", "zephyr helper only"),
    ]);
    expect(index.search("zephyr quasar").map((s) => s.name)).toEqual(["both-tools"]);
    expect(index.search("zephyr quasar nebula").map((s) => s.name).sort()).toEqual(["both-tools", "one-tool"]);
    index.close();
  });

  test("takes any text as query without throwing", () => {
    const index = new SkillSearchIndex(INVENTED);
    const safe = [
      "",
      "   ",
      '"',
      "'",
      "*",
      "**",
      "NEAR",
      "NEAR(json pretty)",
      "-",
      "+",
      "&&",
      "||",
      "()",
      "{}",
      ":",
      "^",
      "!!!",
      '"json"',
      "json OR csv",
      "json -csv",
      "foo-bar",
      "x".repeat(10_000),
      Array.from({ length: 5_000 }, (_, i) => `word${i}`).join(" "),
      Array.from({ length: 500 }, () => "json").join(" "),
    ];
    for (const q of safe) expect(Array.isArray(index.search(q, 5))).toBe(true);
    expect(index.search('"json"', 5).some((s) => s.name === "json-format")).toBe(true);
    expect(index.search("json OR csv", 5).length).toBeGreaterThan(0);
    expect(index.search("json", 2).length).toBeLessThanOrEqual(2);
    expect(index.search("json", 0)).toEqual([]);
    expect(index.search("json", -3)).toEqual([]);
    index.close();
  });

  test("returns a stable order on ties", () => {
    const forward = new SkillSearchIndex([
      makeSkill("aaaa-json", "identical words here", "same body"),
      makeSkill("bbbb-json", "identical words here", "same body"),
    ]);
    const backward = new SkillSearchIndex([
      makeSkill("bbbb-json", "identical words here", "same body"),
      makeSkill("aaaa-json", "identical words here", "same body"),
    ]);
    const first = forward.search("json", 10).map((s) => s.name);
    expect(first).toEqual(["aaaa-json", "bbbb-json"]);
    expect(backward.search("json", 10).map((s) => s.name)).toEqual(first);
    expect(forward.search("json", 10).map((s) => s.name)).toEqual(first);
    forward.close();
    backward.close();
  });

  test("finds same-job pairs written in different words", () => {
    const index = new SkillSearchIndex(INVENTED);
    const pairs = index.similarPairs(8);
    const names = pairs.map((p) => (p.a.name < p.b.name ? `${p.a.name}+${p.b.name}` : `${p.b.name}+${p.a.name}`));
    const found = WANTED.filter((w) => names.includes(w));
    expect(new Set(names).size).toBe(names.length);
    expect(pairs.every((p) => p.a.name !== p.b.name)).toBe(true);
    expect(pairs.every((p, i) => i === 0 || pairs[i - 1]!.score >= p.score)).toBe(true);
    expect(found).toHaveLength(WANTED.length);
    expect(pairs).toHaveLength(4);
    index.close();
  });

  test("leaves out pairs that share only a body word", () => {
    const index = new SkillSearchIndex([
      makeSkill("alpha-tool", "handles zephyr tasks", "plain words"),
      makeSkill("beta-helper", "does other work", "mentions zephyr once"),
      makeSkill("gamma-tool", "handles zephyr tasks", "plain words"),
    ]);
    const pairs = index.similarPairs(10);
    expect(pairs.map((p) => `${p.a.name}+${p.b.name}`)).toEqual(["alpha-tool+gamma-tool"]);
    expect(pairs.every((p) => p.score > 0)).toBe(true);
    index.close();
  });

  test("honours the pair limit and has empty results for no matches", () => {
    const index = new SkillSearchIndex(INVENTED);
    expect(index.similarPairs(2)).toHaveLength(2);
    expect(index.similarPairs(0)).toEqual([]);
    expect(index.search("nothing-matches-anywhere-xyz", 10)).toEqual([]);
    const lonely = new SkillSearchIndex([makeSkill("solo-tool", "unique rainbow waffle")]);
    expect(lonely.similarPairs(10)).toEqual([]);
    lonely.close();
    index.close();
  });
});
