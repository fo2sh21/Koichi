import { describe, expect, test } from "bun:test";
import { SkillSearchIndex, type SimilarSkillPair } from "../src/skills/index-search.ts";
import type { Skill } from "../src/skills/types.ts";

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function makeSkill(i: number, description: string, body: string): Skill {
  const name = `skill-${String(i).padStart(4, "0")}`;
  return {
    name,
    layer: "user",
    dir: `/invented/${i}`,
    description,
    body,
    raw: `---\nname: ${name}\ndescription: ${description}\n---\n${body}`,
    hash: String(i).padStart(64, "0"),
    textOnly: true,
    manualOnly: false,
    allowedTools: [],
    requiresTools: [],
    paths: [],
  };
}

const MAX_PAIR_HITS = 50;

function compareSkills(a: Skill, b: Skill): number {
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  if (a.hash !== b.hash) return a.hash < b.hash ? -1 : 1;
  return 0;
}

function oldSimilarPairs(index: SkillSearchIndex, limit: number): SimilarSkillPair[] {
  const inner = index as unknown as {
    docs: { skill: Skill; all: Set<string>; nameWords: Set<string>; distinctive: string[] }[];
    idf: Map<string, number>;
    match(tokens: readonly string[], mode: "all" | "any"): { index: number; score: number }[];
  };
  const cap = Math.floor(limit);
  if (!Number.isFinite(cap) || cap <= 0) return [];
  const pairs = new Map<string, { i: number; j: number; score: number }>();
  for (let i = 0; i < inner.docs.length; i++) {
    const doc = inner.docs[i]!;
    if (doc.distinctive.length === 0) continue;
    const hits = inner.match(doc.distinctive, "any").slice(0, MAX_PAIR_HITS);
    for (const hit of hits) {
      const j = hit.index;
      if (j === i) continue;
      const other = inner.docs[j]!;
      let score = 0;
      for (const word of doc.all) {
        if (!other.all.has(word)) continue;
        const weight = doc.nameWords.has(word) || other.nameWords.has(word) ? 1.5 : 1;
        score += (inner.idf.get(word) ?? 0) * weight;
      }
      const lo = Math.min(i, j);
      const hi = Math.max(i, j);
      const key = `${lo}:${hi}`;
      if (score <= 0) continue;
      if (!pairs.has(key)) pairs.set(key, { i: lo, j: hi, score });
    }
  }
  const out: SimilarSkillPair[] = [];
  for (const pair of pairs.values()) {
    let a = inner.docs[pair.i]!.skill;
    let b = inner.docs[pair.j]!.skill;
    if (compareSkills(a, b) > 0) [a, b] = [b, a];
    out.push({ a, b, score: Math.round(pair.score * 1e6) / 1e6 });
  }
  out.sort((x, y) => {
    if (x.score !== y.score) return y.score - x.score;
    const byA = compareSkills(x.a, y.a);
    return byA !== 0 ? byA : compareSkills(x.b, y.b);
  });
  return out.slice(0, cap);
}

function pairNames(pairs: readonly SimilarSkillPair[]): string[] {
  return pairs.map((pair) => `${pair.a.name}+${pair.b.name}:${pair.score}`);
}

function generatedSparse(count: number): Skill[] {
  return Array.from({ length: count }, (_, i) => {
    const group = i % 25;
    return makeSkill(
      i,
      `topic${group} helper unique${i} item${i}`,
      `Detailed instructions for topic${group} and extra${i}.`,
    );
  });
}

function generatedDense(count: number): Skill[] {
  return Array.from({ length: count }, (_, i) =>
    makeSkill(
      i,
      `alpha beta gamma delta common helper group${i % 7} item${i}`,
      `common alpha beta gamma delta notes for group${i % 7}.`,
    ),
  );
}

describe("lane S: in-memory similar pairs", () => {
  test("matches the old FTS pair search on a generated sparse set of 200 skills", () => {
    const skills = generatedSparse(200);
    const index = new SkillSearchIndex(skills);
    expect(pairNames(index.similarPairs(10_000))).toEqual(pairNames(oldSimilarPairs(index, 10_000)));
    index.close();
  });

  test("matches the old FTS pair search on a dense generated set of 200 skills", () => {
    const skills = generatedDense(200);
    const index = new SkillSearchIndex(skills);
    expect(pairNames(index.similarPairs(10_000))).toEqual(pairNames(oldSimilarPairs(index, 10_000)));
    index.close();
  });

  test("ranks 5,000 skills well under two seconds and returns distinct scored pairs", () => {
    const skills = Array.from({ length: 5000 }, (_, i) => {
      const name = `skill-${i}`;
      return {
        ...makeSkill(i, `Helper for topic-${i % 200} workflow-${i % 50} task-${i % 10} alpha-${i}`, `Detailed instructions for topic-${i % 200} and workflow-${i % 50}.`),
        name,
      };
    });
    const index = new SkillSearchIndex(skills);
    const started = performance.now();
    const pairs = index.similarPairs(80);
    const elapsed = performance.now() - started;
    index.close();
    expect(elapsed).toBeLessThan(2000);
    expect(pairs).toHaveLength(80);
    expect(pairs.every((pair) => pair.a.name !== pair.b.name && pair.score > 0)).toBe(true);
    expect(new Set(pairs.map((pair) => `${pair.a.name}+${pair.b.name}`)).size).toBe(pairs.length);
    expect(pairs.every((pair, i) => i === 0 || pairs[i - 1]!.score >= pair.score)).toBe(true);
  });

  test("common words still match on a small set", () => {
    const skills = [
      makeSkill(0, "shared zephyr notes", "plain"),
      makeSkill(1, "shared quasar notes", "plain"),
      makeSkill(2, "other words", "mentions shared once"),
    ];
    const index = new SkillSearchIndex(skills);
    const pairs = index.similarPairs(10);
    expect(pairs.map((pair) => `${pair.a.name}+${pair.b.name}`)).toEqual(["skill-0000+skill-0001"]);
    index.close();
  });
});
