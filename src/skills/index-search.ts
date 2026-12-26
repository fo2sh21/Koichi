import { openDatabase, type SqlDb } from "../core/sqlite.ts";
import type { Skill } from "./types.ts";

export interface SimilarSkillPair {
  a: Skill;
  b: Skill;
  score: number;
}

export const SKILL_NAME_WEIGHT = 10;
export const SKILL_DESCRIPTION_WEIGHT = 5;
export const SKILL_BODY_WEIGHT = 1;
const DEFAULT_SEARCH_LIMIT = 10;
const DEFAULT_PAIR_LIMIT = 20;
const MAX_QUERY_TOKENS = 32;
const MAX_QUERY_TOKEN_CHARS = 100;
const MAX_SIMILAR_WORDS = 24;
const MAX_PAIR_HITS = 50;
const LARGE_SKILL_SET = 400;
const LARGE_WORD_SHARE = 0.1;

export const SKILL_SEARCH_STOPWORDS = new Set(
  (
    "a an the and or but if then than that this these those of to in on for with from by at as is are was were be been being " +
    "it its into your you user users use used uses using when before after over under not no only also any all each per can " +
    "may will should would could do does did make makes made get gets got run runs running file files folder folders project " +
    "projects skill skills agent agents help helps helping work works working need needs so such up down out off about more " +
    "most very just like same different other others them they their there here what which who how why where whether while " +
    "during through across between without within again once every some many much few own both either neither one two three " +
    "create creates creating write writes writing read reads reading edit edits editing update updates updating check checks " +
    "checking fix fixes fixing convert converts converting generate generates generating build builds building parse parses " +
    "parsing text texts data code simple small large new old easy quick document documents"
  ).split(/\s+/),
);

function words(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function queryTokens(query: string): string[] {
  if (typeof query !== "string") return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of words(query)) {
    if (out.length >= MAX_QUERY_TOKENS) break;
    const token = raw.slice(0, MAX_QUERY_TOKEN_CHARS);
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

function compareSkills(a: Skill, b: Skill): number {
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  if (a.hash !== b.hash) return a.hash < b.hash ? -1 : 1;
  return 0;
}

function foldedWord(word: string): string {
  return word.normalize("NFD").replace(/\p{M}+/gu, "");
}

interface IndexedSkill {
  skill: Skill;
  all: Set<string>;
  nameWords: Set<string>;
  distinctive: string[];
  distinctiveKeys: string[];
}

export class SkillSearchIndex {
  private readonly db: SqlDb;
  private readonly docs: IndexedSkill[];
  private readonly idf = new Map<string, number>();
  private readonly wordIndex = new Map<string, number[]>();

  constructor(skills: readonly Skill[]) {
    this.db = openDatabase(":memory:");
    this.db.exec(
      "CREATE VIRTUAL TABLE skill_fts USING fts5(name, description, body, tokenize='unicode61 remove_diacritics 2')",
    );
    const insert = this.db.query(
      "INSERT INTO skill_fts(rowid, name, description, body) VALUES (?, ?, ?, ?)",
    );
    const kept = skills.map((skill) => ({ skill, name: skill.name ?? "", description: skill.description ?? "", body: skill.body ?? "" }));
    for (let i = 0; i < kept.length; i++) {
      const row = kept[i]!;
      insert.run(i + 1, row.name, row.description, row.body);
    }

    const raw = kept.map((row) => {
      const nameList = words(row.name).filter((w) => w.length >= 2 && !SKILL_SEARCH_STOPWORDS.has(w));
      const descList = words(row.description).filter((w) => w.length >= 2 && !SKILL_SEARCH_STOPWORDS.has(w));
      const nameWords = new Set(nameList);
      const all = new Set([...nameList, ...descList]);
      return { skill: row.skill, all, nameWords, nameList, descList };
    });
    const df = new Map<string, number>();
    for (const d of raw) for (const t of d.all) df.set(t, (df.get(t) ?? 0) + 1);
    const n = Math.max(1, raw.length);
    for (const [t, count] of df) this.idf.set(t, Math.log(1 + n / (1 + count)));
    this.docs = raw.map((d) => {
      const unique = Array.from(new Set([...d.nameList, ...d.descList]));
      unique.sort((x, y) => (this.idf.get(y) ?? 0) - (this.idf.get(x) ?? 0));
      const distinctive = unique.slice(0, MAX_SIMILAR_WORDS);
      return {
        skill: d.skill,
        all: d.all,
        nameWords: d.nameWords,
        distinctive,
        distinctiveKeys: distinctive.map(foldedWord),
      };
    });
    for (let i = 0; i < kept.length; i++) {
      const row = kept[i]!;
      const tokens = new Set<string>();
      for (const word of [...words(row.name), ...words(row.description), ...words(row.body)]) tokens.add(foldedWord(word));
      for (const token of tokens) {
        let list = this.wordIndex.get(token);
        if (!list) {
          list = [];
          this.wordIndex.set(token, list);
        }
        list.push(i);
      }
    }
  }

  private match(tokens: readonly string[], mode: "all" | "any"): Array<{ index: number; score: number }> {
    if (tokens.length === 0 || this.docs.length === 0) return [];
    const phrases = tokens.map((t) => `"${t.replace(/"/g, '""')}"`);
    const expr = phrases.join(mode === "all" ? " AND " : " OR ");
    let rows: Array<{ id: number; score: number }>;
    try {
      rows = this.db
        .query(
          `SELECT rowid AS id, bm25(skill_fts, ${SKILL_NAME_WEIGHT}, ${SKILL_DESCRIPTION_WEIGHT}, ${SKILL_BODY_WEIGHT}) AS score FROM skill_fts WHERE skill_fts MATCH ? ORDER BY score ASC, rowid ASC`,
        )
        .all(expr) as Array<{ id: number; score: number }>;
    } catch {
      return [];
    }
    const hits: Array<{ index: number; score: number }> = [];
    for (const row of rows) {
      const index = Number(row.id) - 1;
      const doc = this.docs[index];
      if (!doc) continue;
      hits.push({ index, score: Number(row.score) });
    }
    hits.sort((x, y) => {
      if (x.score !== y.score) return x.score - y.score;
      return compareSkills(this.docs[x.index]!.skill, this.docs[y.index]!.skill);
    });
    return hits;
  }

  search(query: string, limit: number = DEFAULT_SEARCH_LIMIT): Skill[] {
    const cap = Math.floor(limit);
    if (!Number.isFinite(cap) || cap <= 0) return [];
    const tokens = queryTokens(query);
    if (tokens.length === 0) return [];
    let hits = this.match(tokens, "all");
    if (hits.length === 0) hits = this.match(tokens, "any");
    return hits.slice(0, cap).map((hit) => this.docs[hit.index]!.skill);
  }

  private candidateIndexes(i: number, large: boolean): Iterable<number> {
    const doc = this.docs[i]!;
    if (large) {
      const seen = new Set<number>();
      for (const key of doc.distinctiveKeys) {
        const list = this.wordIndex.get(key);
        if (!list || list.length >= this.docs.length * LARGE_WORD_SHARE) continue;
        for (const index of list) seen.add(index);
      }
      return seen;
    }
    const seen = new Set<number>();
    for (const key of doc.distinctiveKeys) {
      const list = this.wordIndex.get(key);
      if (!list) continue;
      for (const index of list) {
        seen.add(index);
        if (seen.size > MAX_PAIR_HITS) {
          return this.match(doc.distinctive, "any")
            .slice(0, MAX_PAIR_HITS)
            .map((hit) => hit.index);
        }
      }
    }
    return seen;
  }

  similarPairs(limit: number = DEFAULT_PAIR_LIMIT): SimilarSkillPair[] {
    const cap = Math.floor(limit);
    if (!Number.isFinite(cap) || cap <= 0) return [];
    const large = this.docs.length >= LARGE_SKILL_SET;
    const pairs = new Map<string, { i: number; j: number; score: number }>();
    for (let i = 0; i < this.docs.length; i++) {
      const doc = this.docs[i]!;
      if (doc.distinctive.length === 0) continue;
      for (const j of this.candidateIndexes(i, large)) {
        if (j === i) continue;
        const other = this.docs[j]!;
        let score = 0;
        for (const word of doc.all) {
          if (!other.all.has(word)) continue;
          const weight = doc.nameWords.has(word) || other.nameWords.has(word) ? 1.5 : 1;
          score += (this.idf.get(word) ?? 0) * weight;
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
      let a = this.docs[pair.i]!.skill;
      let b = this.docs[pair.j]!.skill;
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

  close(): void {
    this.db.close();
  }
}
