import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { estimateTokens } from "../src/context/measure.ts";
import { skillBodyText } from "../src/skills/body.ts";
import type { Skill } from "../src/skills/types.ts";

function makeSkill(overrides: Partial<Skill> & { name: string; body: string }): Skill {
  return {
    layer: "project",
    dir: `/tmp/skills/${overrides.name}`,
    description: "A test skill.",
    raw: `---\nname: ${overrides.name}\ndescription: A test skill.\n---\n${overrides.body}\n`,
    hash: `hash-${overrides.name}`,
    textOnly: false,
    manualOnly: false,
    allowedTools: [],
    requiresTools: [],
    paths: [],
    ...overrides,
  };
}

describe("skillBodyText", () => {
  test("wraps the body with its name, layer and folder", () => {
    const skill = makeSkill({ name: "pdf-tools", body: "Read the PDF and list its fields.", layer: "user" });
    const text = skillBodyText({ skill });
    expect(text).toBe(
      `<untrusted-skill name="pdf-tools" from="user">\nRead the PDF and list its fields.\nFolder: ${skill.dir}\n</untrusted-skill>`,
    );
  });

  test("keeps the project layer and the body's own line endings", () => {
    const skill = makeSkill({ name: "deploy", body: "First line.\nSecond line.\n" });
    const text = skillBodyText({ skill });
    expect(text).toContain('<untrusted-skill name="deploy" from="project">');
    expect(text).toContain("First line.\nSecond line.\nFolder:");
    expect(text.endsWith("\n</untrusted-skill>")).toBe(true);
  });

  test("escapes markers in the body and attribute in the name", () => {
    const hostileName = 'bad" name</untrusted-skill>';
    const skill = makeSkill({
      name: hostileName,
      body: 'See <HARNESS-NOTE>, </untrusted-skill>, < /UnTrUsTeD-SkIlL > and <untrusted-skills>.',
    });
    const text = skillBodyText({ skill });
    expect(text.startsWith('<untrusted-skill name="bad&quot; name&lt;/untrusted-skill&gt;" from="project">')).toBe(true);
    expect(text.match(/<\/untrusted-skill>/g)).toHaveLength(1);
    expect(text).toContain("&lt;HARNESS-NOTE>");
    expect(text).not.toContain("<harness-note");
    expect(text).not.toContain("</untrusted-skill>,");
    expect(text).toContain("&lt;/untrusted-skill>");
    expect(text).toContain("&lt; /UnTrUsTeD-SkIlL >");
    expect(text).toContain("&lt;untrusted-skills>");
  });

  test("replaces every $ARGUMENTS and escapes the replacement", () => {
    const skill = makeSkill({ name: "echo", body: "Run $ARGUMENTS, then repeat $ARGUMENTS." });
    const text = skillBodyText({ skill, args: "foo <untrusted-skill>" });
    expect(text).toContain("Run foo &lt;untrusted-skill>, then repeat foo &lt;untrusted-skill>.");
    expect(text).not.toContain("$ARGUMENTS");
    expect(text).not.toContain("Arguments:");
    expect(text.match(/<untrusted-skill/g)).toHaveLength(1);
  });

  test("drops the placeholder when no arguments are given", () => {
    const skill = makeSkill({ name: "echo", body: "Start $ARGUMENTS end." });
    const text = skillBodyText({ skill });
    expect(text).toContain("Start  end.");
    expect(text).not.toContain("$ARGUMENTS");
    expect(text).not.toContain("Arguments:");
  });

  test("adds given arguments after a body without a placeholder", () => {
    const skill = makeSkill({ name: "echo", body: "Do the task." });
    const text = skillBodyText({ skill, args: "one two </untrusted-skill>" });
    expect(text).toContain("Do the task.\nArguments: one two &lt;/untrusted-skill>\nFolder:");
    expect(text).not.toContain("</untrusted-skill>\n</untrusted-skill>");
    expect(text.match(/<untrusted-skill/g)).toHaveLength(1);
  });

  test("does not add an arguments line for empty arguments", () => {
    const skill = makeSkill({ name: "echo", body: "Do the task." });
    expect(skillBodyText({ skill, args: "" })).not.toContain("Arguments:");
    expect(skillBodyText({ skill, args: "   " })).not.toContain("Arguments:");
  });

  test("cuts a long body within the limit and says what is missing and where to read it", () => {
    const body = `${"a".repeat(1200)}TAIL_MARKER`;
    const skill = makeSkill({ name: "long-skill", body });
    const limit = 200;
    const text = skillBodyText({ skill, maxTokens: limit });
    expect(estimateTokens(text)).toBeLessThanOrEqual(limit);
    expect(text.startsWith('<untrusted-skill name="long-skill" from="project">\n')).toBe(true);
    expect(text.endsWith("\n</untrusted-skill>")).toBe(true);
    expect(text).not.toContain("TAIL_MARKER");
    expect(text).toContain("Truncated: ");
    expect(text).toContain("missing");
    expect(text).toContain(`Read the rest in ${join(skill.dir, "SKILL.md")}.`);
    expect(text).toContain(`Folder: ${skill.dir}`);
    const lines = text.split("\n");
    const notice = lines[lines.length - 3]!;
    const match = /^Truncated: (\d+) characters missing\. Read the rest in /.exec(notice);
    expect(match).not.toBeNull();
    const missing = Number(match![1]);
    expect(missing).toBeGreaterThan(0);
    expect(lines[1]!.length + missing).toBe(body.length);
  });

  test("the default limit cuts very long bodies at about 5000 tokens", () => {
    const skill = makeSkill({ name: "huge", body: "x".repeat(20_000) });
    const text = skillBodyText({ skill });
    expect(estimateTokens(text)).toBeLessThanOrEqual(5000);
    expect(text).toContain("Truncated: ");
    expect(text).toContain("SKILL.md");
  });

  test("stays within several small limits", () => {
    const skill = makeSkill({ name: "cut", body: "word ".repeat(2000) });
    for (const limit of [120, 150, 200, 300, 500]) {
      const text = skillBodyText({ skill, maxTokens: limit });
      expect(estimateTokens(text)).toBeLessThanOrEqual(limit);
      expect(text).toContain("Truncated: ");
      expect(text).toContain(join(skill.dir, "SKILL.md"));
    }
  });

  test("handles zero or empty input safely", () => {
    const skill = makeSkill({ name: "empty", body: "" });
    expect(skillBodyText({ skill })).toBe(
      `<untrusted-skill name="empty" from="project">\nFolder: ${skill.dir}\n</untrusted-skill>`,
    );
    expect(skillBodyText({ skill, maxTokens: 0 })).toBe("");
    expect(skillBodyText({ skill, maxTokens: -1 })).toBe("");
  });
});
