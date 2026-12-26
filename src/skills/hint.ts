import { SKILL_BODY_WEIGHT, SKILL_DESCRIPTION_WEIGHT, SKILL_NAME_WEIGHT, SKILL_SEARCH_STOPWORDS } from "./index-search.ts";
import type { Skill } from "./types.ts";

/**
 * Pure lexical skill hint matcher.
 *
 * Uses the same name/description word weights as SkillSearchIndex, but scores
 * only the matching tokens themselves (no FTS any-token fallback) so a hint is
 * emitted only when the evidence is clear.
 */
export const HINT_MAX_SKILLS = 2;
const MIN_MATCH_SCORE = SKILL_DESCRIPTION_WEIGHT * 0.7;
const SECOND_SKILL_FACTOR = 0.65;

const EXTRA_STOPWORDS = new Set(
  (
    "please thanks thank hi hello hey yes yeah okay ok sure maybe really actually basically simply just quite very too also " +
    "still already yet again once now today tonight tomorrow later soon want wants wanted wanting need needs needed needing " +
    "like likes liked liking prefer prefers preferred try tries trying tried attempt attempts attempting attempted " +
    "look looks looking looked see sees seeing saw tell tells telling told say says saying said ask asks asking asked " +
    "answer answers answering answered reply replies replying replied respond responds responding responded " +
    "let lets letting give gives giving gave put puts putting keep keeps keeping kept leave leaves leaving left " +
    "call calls calling called take takes taking took thing things stuff something anything nothing everything someone anyone everyone " +
    "way ways kind sort lot lots bit little good bad better best worse worst great fine nice quick quickly fast slow slowly " +
    "easy easily hard small big large huge simple complex complicated difficult " +
    "continue continues continuing continued next previous proceed proceeds proceeding proceeded " +
    "start starts starting started stop stops stopping stopped finish finishes finishing finished complete completes completing completed " +
    "end ends ending ended wait waits waiting waited ready " +
    "todo fix fixes fixing fixed bug bugs issue issues problem problems error errors test tests testing tested " +
    "suite suites case cases example examples input inputs output outputs result results value values " +
    "code codes coding coded file files folder folders project projects repo repos repository repositories " +
    "branch branches diff patches patch line lines function functions method methods class classes module modules " +
    "script scripts command commands shell terminal program programs app apps application applications system systems " +
    "tool tools skill skills agent agents task tasks prompt prompts setup " +
    "change changes changing changed modify modifies modifying modified edit edits editing edited add adds adding added " +
    "remove removes removing removed delete deletes deleting deleted move moves moving moved rename renames renaming renamed " +
    "copy copies copying copied save saves saving saved load loads loading loaded open opens opening opened close closes closing closed " +
    "get gets getting got set sets setting settings configure configures configuring configured install installs installing installed " +
    "build builds building built compile compiles compiling compiled run runs running ran execute executes executing executed " +
    "check checks checking checked review reviews reviewing reviewed inspect inspects inspecting inspected verify verifies verifying verified " +
    "ensure ensures ensuring ensured find finds finding found search searches searching searched locate locates locating show shows showing showed " +
    "list lists listing listed display displays displaying displayed write writes writing written read reads reading update updates updating updated " +
    "rewrite rewrites rewriting improve improves improving improved optimize optimizes optimizing optimized refactor refactors refactoring refactored " +
    "clean cleans cleaning cleaned cleanup explain explains explaining explained describe describes describing described " +
    "summarize summarizes summarizing summarized summary summaries generate generates generating generated create creates creating created " +
    "produce produces producing produced transform transforms transforming transformed handle handles handling handled " +
    "process processes processing processed support supports supporting supported work works working worked help helps helping helped " +
    "assist assists assisting assisted guide guides guiding guided use uses using used make makes making made " +
    "do does doing done has have had having will would should could can may might must shall " +
    "git page pages service services web variable variables my me mine our ours we us"
  ).split(/\s+/),
);

function normalizeToken(raw: string): string {
  if (raw.length > 4 && raw.endsWith("ies")) return `${raw.slice(0, -3)}y`;
  if (raw.length > 4 && /(?:ss|sh|ch|x|z)es$/.test(raw)) return raw.slice(0, -2);
  if (raw.length > 3 && raw.endsWith("s") && !/(?:ss|us|is)$/.test(raw)) return raw.slice(0, -1);
  return raw;
}

function isStopword(raw: string, normalized: string): boolean {
  return (
    SKILL_SEARCH_STOPWORDS.has(raw) ||
    SKILL_SEARCH_STOPWORDS.has(normalized) ||
    EXTRA_STOPWORDS.has(raw) ||
    EXTRA_STOPWORDS.has(normalized)
  );
}

function tokens(text: string): string[] {
  if (typeof text !== "string" || text.length === 0) return [];
  const out = new Set<string>();
  for (const raw of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    const normalized = normalizeToken(raw);
    if (normalized.length < 2 || isStopword(raw, normalized)) continue;
    out.add(normalized);
  }
  return [...out];
}

interface HintDoc {
  name: string;
  nameTokens: Set<string>;
  descriptionTokens: Set<string>;
  bodyTokens: Set<string>;
  allTokens: Set<string>;
}

/**
 * Choose 0, 1 or 2 skill names whose name/description clearly matches the
 * message. Pure and deterministic: no model call, no I/O.
 */
export function hintSkills(message: string, skills: readonly Skill[]): string[] {
  if (typeof message !== "string" || message.trim() === "" || skills.length === 0) return [];
  const query = tokens(message);
  if (query.length === 0) return [];

  const docs: HintDoc[] = [];
  const seenNames = new Set<string>();
  for (const skill of skills) {
    const name = typeof skill.name === "string" ? skill.name.trim() : "";
    if (name === "" || seenNames.has(name)) continue;
    seenNames.add(name);
    const nameTokens = new Set(tokens(name));
    const descriptionTokens = new Set(tokens(skill.description ?? ""));
    const bodyTokens = new Set(tokens(skill.body ?? ""));
    docs.push({
      name,
      nameTokens,
      descriptionTokens,
      bodyTokens,
      allTokens: new Set([...nameTokens, ...descriptionTokens, ...bodyTokens]),
    });
  }
  const n = docs.length;
  if (n === 0) return [];

  const df = new Map<string, number>();
  for (const doc of docs) {
    for (const token of doc.allTokens) df.set(token, (df.get(token) ?? 0) + 1);
  }
  const maxIdf = Math.log(1 + n / 2);

  const scored: { name: string; score: number }[] = [];
  for (const doc of docs) {
    let score = 0;
    let matched = false;
    for (const token of query) {
      const inName = doc.nameTokens.has(token);
      const inDescription = doc.descriptionTokens.has(token);
      const inBody = doc.bodyTokens.has(token);
      if (!inName && !inDescription && !inBody) continue;
      const rarity = Math.log(1 + n / (1 + (df.get(token) ?? 1))) / maxIdf;
      const weight = inName ? SKILL_NAME_WEIGHT : inDescription ? SKILL_DESCRIPTION_WEIGHT : SKILL_BODY_WEIGHT;
      score += weight * rarity;
      if (inName || inDescription) matched = true;
    }
    if (matched && score >= MIN_MATCH_SCORE) scored.push({ name: doc.name, score });
  }
  if (scored.length === 0) return [];

  scored.sort((a, b) => b.score - a.score || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const out = [scored[0]!.name];
  const second = scored[1];
  if (second && out.length < HINT_MAX_SKILLS && second.score >= Math.max(MIN_MATCH_SCORE, scored[0]!.score * SECOND_SKILL_FACTOR)) {
    out.push(second.name);
  }
  return out;
}

/** Fixed Koichi wording: skill names only, never skill body or description text. */
export function renderSkillHint(names: readonly string[]): string | undefined {
  const clean = names
    .filter((name) => typeof name === "string" && name.trim() !== "" && !/[\r\n]/.test(name))
    .slice(0, HINT_MAX_SKILLS);
  if (clean.length === 0) return undefined;
  return clean.map((name) => `A skill may fit this task: ${name}. Open it with the skill tool if it does.`).join(" ");
}
