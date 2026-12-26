import { describe, expect, test } from "bun:test";
import { estimateTokens } from "../src/context/measure.ts";
import { escapeSkillText, skillListText, type SkillListInput } from "../src/skills/list.ts";
import type { Skill } from "../src/skills/types.ts";

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function displayName(skill: Skill): string {
  return escapeSkillText(oneLine(String(skill.name ?? "")));
}

function displayDescription(skill: Skill): string {
  const flat = oneLine(String(skill.description ?? ""));
  const chars = Array.from(flat);
  return escapeSkillText(chars.length > 200 ? `${chars.slice(0, 200).join("")}…(cut)` : flat);
}

function moreLine(count: number): string {
  return `${count} more ${count === 1 ? "skill" : "skills"} can be found by searching with the \`skill\` tool.`;
}

function oldSkillListText(input: SkillListInput): string {
  const { skills, windowTokens } = input;
  if (!Array.isArray(skills) || skills.length === 0) return "";
  if (!Number.isFinite(windowTokens) || windowTokens <= 0) return "";
  const budget = Math.floor(windowTokens / 100);
  if (budget <= 0) return "";
  const opens = new Map<string, number>();
  if (input.opens) {
    const source = input.opens as ReadonlyMap<string, number> | Readonly<Record<string, number>>;
    if (typeof (source as ReadonlyMap<string, number>).get === "function") {
      for (const [k, v] of (source as ReadonlyMap<string, number>).entries()) opens.set(k, v);
    } else {
      for (const [k, v] of Object.entries(source)) opens.set(k, v);
    }
  }
  const pinned = new Set<string>();
  if (input.pinned) {
    const source = input.pinned as ReadonlySet<string> | readonly string[] | Readonly<Record<string, unknown>>;
    if (typeof (source as ReadonlySet<string>).has === "function") {
      for (const name of source as ReadonlySet<string>) pinned.add(name);
    } else if (Array.isArray(source)) {
      for (const name of source as readonly string[]) pinned.add(name);
    } else {
      for (const [name, on] of Object.entries(source as Readonly<Record<string, unknown>>)) if (on) pinned.add(name);
    }
  }
  const entries = skills.map((skill) => {
    const name = displayName(skill);
    const description = displayDescription(skill);
    const bare = `- ${name}`;
    const full = description.length > 0 ? `${bare}: ${description}` : bare;
    return { skill, pinned: pinned.has(skill.name), opens: opens.get(skill.name) ?? 0, full, bare, withDescription: description.length > 0, kept: true };
  });
  entries.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.opens !== b.opens) return b.opens - a.opens;
    const textA = a.skill.name;
    const textB = b.skill.name;
    const cmp = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);
    return cmp(textA, textB) || cmp(a.skill.layer, b.skill.layer) || cmp(a.skill.hash, b.skill.hash) || cmp(a.full, b.full);
  });
  const render = (): string => {
    const lines = ["<untrusted-skills>"];
    let missing = 0;
    for (const entry of entries) {
      if (!entry.kept) {
        missing++;
        continue;
      }
      lines.push(entry.withDescription ? entry.full : entry.bare);
    }
    if (missing > 0) lines.push(moreLine(missing));
    lines.push("</untrusted-skills>");
    return lines.join("\n");
  };
  const fits = (text: string): boolean => estimateTokens(text) <= budget;
  let text = render();
  if (fits(text)) return text;
  const leastUsedFirst = [...entries].reverse();
  for (const entry of leastUsedFirst) {
    if (!entry.withDescription) continue;
    entry.withDescription = false;
    text = render();
    if (fits(text)) return text;
  }
  for (const entry of leastUsedFirst) {
    if (!entry.kept) continue;
    entry.kept = false;
    text = render();
    if (fits(text)) return text;
  }
  const wrapperOnly = "<untrusted-skills>\n</untrusted-skills>";
  return fits(wrapperOnly) ? wrapperOnly : "";
}

function makeSkill(name: string, description: string, overrides: Partial<Skill> = {}): Skill {
  return {
    name,
    layer: "project",
    dir: `/tmp/${name}`,
    description,
    body: "Body.",
    raw: "Body.",
    hash: `hash-${name}`,
    textOnly: false,
    manualOnly: false,
    allowedTools: [],
    requiresTools: [],
    paths: [],
    ...overrides,
  };
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

describe("skillListText scaling and equivalence", () => {
  test("matches the old drop-one-at-a-time algorithm on random lists and budgets", () => {
    const rand = rng(20261226);
    const words = ["alpha", "beta", "gamma", "delta", "fix", "review", "deploy", "sql", "emoji", "line", "😀", "<marker>"];
    for (let round = 0; round < 120; round++) {
      const n = Math.floor(rand() * 18);
      const skills: Skill[] = [];
      for (let i = 0; i < n; i++) {
        const name = rand() < 0.1 ? `Bad <${words[Math.floor(rand() * words.length)]}> ${i}` : `skill-${i}-${rand() < 0.5 ? "a" : "b"}`;
        const len = Math.floor(rand() * 240);
        const description = rand() < 0.2 ? "" : `${words[Math.floor(rand() * words.length)]} ${"x".repeat(len)} ${rand() < 0.2 ? "line\nbreak\t more" : ""}`;
        skills.push(makeSkill(name, description, { layer: rand() < 0.5 ? "user" : "project", hash: `h${Math.floor(rand() * 5)}` }));
      }
      const opens: Record<string, number> = {};
      const pinned: string[] = [];
      for (const s of skills) {
        if (rand() < 0.5) opens[s.name] = Math.floor(rand() * 8);
        if (rand() < 0.15) pinned.push(s.name);
      }
      const full = oldSkillListText({ skills, windowTokens: 10_000_000 });
      const fullTokens = estimateTokens(full);
      const budget = Math.max(1, Math.floor(rand() * (fullTokens + 25)));
      const windowTokens = rand() < 0.05 ? Math.floor(rand() * 150) : budget * 100 + Math.floor(rand() * 100);
      const input: SkillListInput = { skills, windowTokens, opens, pinned };
      expect(skillListText(input)).toBe(oldSkillListText(input));
    }
  });

  test("handles exact budget boundaries like the old algorithm", () => {
    const skills = [
      makeSkill("a", "one ".repeat(40)),
      makeSkill("b", "two ".repeat(40)),
      makeSkill("c", ""),
      makeSkill("d", "four ".repeat(10)),
    ];
    const fullTokens = estimateTokens(oldSkillListText({ skills, windowTokens: 1_000_000 }));
    for (let tokens = 0; tokens <= fullTokens + 5; tokens++) {
      expect(skillListText({ skills, windowTokens: tokens * 100 })).toBe(oldSkillListText({ skills, windowTokens: tokens * 100 }));
    }
  });

  test("lists 5,000 skills under 150 ms", () => {
    const skills = Array.from({ length: 5_000 }, (_, i) =>
      makeSkill(`skill-${String(i).padStart(4, "0")}`, `Helper number ${i} ${"description ".repeat(12)}`),
    );
    const input: SkillListInput = { skills, windowTokens: 200_000 };
    skillListText({ skills: skills.slice(0, 10), windowTokens: 200_000 });
    const started = performance.now();
    const text = skillListText(input);
    const elapsed = performance.now() - started;
    expect(text).toContain("<untrusted-skills>");
    expect(elapsed).toBeLessThan(150);
  });
});
