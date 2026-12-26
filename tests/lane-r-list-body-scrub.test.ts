import { describe, expect, test } from "bun:test";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { skillBodyText } from "../src/skills/body.ts";
import { skillListText } from "../src/skills/list.ts";
import type { Skill } from "../src/skills/types.ts";

function makeSkill(name: string, description: string, body = "Body."): Skill {
  return {
    name,
    layer: "project",
    dir: `/tmp/${name}`,
    description,
    body,
    raw: body,
    hash: `hash-${name}`,
    textOnly: true,
    manualOnly: false,
    allowedTools: [],
    requiresTools: [],
    paths: [],
  };
}

describe("lane r skill list and body scrub before cutting", () => {
  test("skillListText does not leak the start of a value straddling the 200 character cut", () => {
    const key = ["Lr2", "List", "Cut", "Value", "AaBbCc", "123456"].join("");
    registerLoadedSecret(key);
    const skill = makeSkill("cut-list", `${"a".repeat(190)}${key} tail`);
    const text = skillListText({ skills: [skill], windowTokens: 200_000 });
    expect(text).not.toContain(key);
    expect(text).not.toContain(key.slice(0, 8));
    expect(text).toContain("[REDACTED");
    expect(text).toContain("…(cut)");
  });

  test("skillListText scrubs encoded and split forms too", () => {
    const key = ["Lr2", "Enc", "Value", "JkLmNp", "556677"].join("");
    registerLoadedSecret(key);
    const b64 = Buffer.from(key, "utf8").toString("base64");
    const pct = encodeURIComponent(key).replace(/[A-Z]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    const split = key.slice(0, 6) + String.fromCharCode(0x200b) + key.slice(6);
    const skills = [
      makeSkill("b64", `use ${b64} here`),
      makeSkill("pct", `use ${pct} here`),
      makeSkill("split", `use ${split} here`),
      makeSkill("json", JSON.stringify({ token: key })),
    ];
    const text = skillListText({ skills, windowTokens: 200_000 });
    expect(text).not.toContain(key);
    expect(text).not.toContain(b64);
    expect(text).not.toContain(encodeURIComponent(key));
    expect(text).not.toContain(split);
  });

  test("skillListText leaves plain skills byte-identical", () => {
    const plain = makeSkill("plain", "Sort rows.\nThen report.");
    expect(skillListText({ skills: [plain], windowTokens: 200_000 })).toBe(
      "<untrusted-skills>\n- plain: Sort rows. Then report.\n</untrusted-skills>",
    );
  });

  test("skillBodyText does not leak the start of a body value straddling the 5,000 token cut", () => {
    const key = ["Lr2", "Body", "Cut", "Value", "DdEeFf", "654321"].join("");
    registerLoadedSecret(key);
    const tile = `${key}____`;
    const body = `${"b".repeat(14_200)}${tile.repeat(60)}`;
    const text = skillBodyText({ skill: makeSkill("cut-body", "desc", body) });
    expect(text).toContain("Truncated:");
    expect(text).not.toContain(key);
    expect(text).not.toContain(key.slice(0, 8));
  });

  test("skillBodyText scrubs arguments before cutting them too", () => {
    const key = ["Lr2", "Args", "Cut", "Value", "GgHhIi", "987654"].join("");
    registerLoadedSecret(key);
    const tile = `${key}____`;
    const args = `${"c".repeat(14_200)}${tile.repeat(60)}`;
    const text = skillBodyText({ skill: makeSkill("cut-args", "desc", "say $ARGUMENTS"), args });
    expect(text).toContain("Truncated:");
    expect(text).not.toContain(key);
    expect(text).not.toContain(key.slice(0, 8));

    const short = skillBodyText({ skill: makeSkill("short-args", "desc", "say $ARGUMENTS"), args: `use ${key} now` });
    expect(short).toContain("say use [REDACTED:VALUE] now");
  });

  test("skillBodyText leaves a plain body byte-identical", () => {
    const skill = makeSkill("plain", "desc", "Do the task.");
    expect(skillBodyText({ skill })).toBe(
      `<untrusted-skill name="plain" from="project">\nDo the task.\nFolder: /tmp/plain\n</untrusted-skill>`,
    );
  });
});
