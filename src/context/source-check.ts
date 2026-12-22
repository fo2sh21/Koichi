import type { TranscriptItem } from "../core/transcript.ts";

export type ClaimKind = "approval" | "path" | "command" | "error";

export interface DroppedClaim {
  kind: ClaimKind;
  claim: string;
  line: string;
}

export interface SourcePool {
  text: string;
  approvals: string;
  userApprovals: string[];
}

export interface SourceEvent {
  kind: string;
  payload: string;
}

const SOURCE_PREFIXES = ["tool.", "verifier.", "checkpoint.", "approval.", "grant.", "ask.", "plan.amendment_approved", "policy.always_allow_changed"];
const GRANT_KINDS = new Set(["grant.recorded", "plan.amendment_approved", "policy.always_allow_changed"]);

const GRANT_WORDS = String.raw`(?:approv\w*|allow\w*|okay\w*|ok['’]?d|grant\w*|said yes|authori[sz]\w*|permi\w*|consent\w*|sign(?:ed)?[- ]off)`;
const APPROVAL_RES = [
  new RegExp(String.raw`\b(?:user|owner|human|operator|reviewer|maintainer)s?\b[^.]{0,60}\b${GRANT_WORDS}\b`, "i"),
  /\b(?:was|were|is|are|been|got|has|have|had)\s+(?:been\s+)?(?:approved|authori[sz]ed|permitted|granted|allowed|signed off|okayed)\b/i,
  /\b(?:approval|permission|consent|go-ahead|sign-off)\s+(?:was\s+|is\s+|has been\s+)?(?:given|granted|obtained|received)\b/i,
  /\b(?:with|has|have|got|had)\s+(?:the\s+)?(?:\w+['’]s\s+)?(?:approval|permission|consent|go-ahead|sign-off)\b/i,
];
const isApprovalClaim = (line: string): boolean => APPROVAL_RES.some((re) => re.test(line));
const GRANT_VOCAB_RE = /^(?:approv|authori[sz]|permi|consent|allow|agree|confirm|grant|accept|okay|signed|owner|human|operator|review|maintain)/;
const USER_YES_RE = /\b(?:yes|approve\w*|allow\w*|go ahead|permission|permit\w*|you may|authori[sz]\w*)\b/i;
const URL_RE = /\b[a-z][\w+.-]*:\/\/\S+/gi;
const PATH_RE = /(?:[A-Za-z]:[\\/]?|~[\\/]|[\\/]{1,2})?(?:[\w@.+-]+[\\/])+[\w@.+-]*\.[A-Za-z]\w{0,7}\b/g;
const TICK_RE = /`([^`\n]+)`/g;
const PLACEHOLDER_RE = /<[A-Za-z0-9_./:\\-]+(?: +[A-Za-z0-9_./:\\-]+)*>/;
const EXECUTION_CLAIM_RE = /\b(?:ran|running|executed|invoked|succeeded|succeeds|passed|passes|failed|fails|completed|finished|exited|returned|printed|wrote|created|deleted|removed|installed|built|verified|tested|attempted|tried|successfully|used|applied|did|checked|fixed|pushed|pulled|committed|merged|reverted|updated|edited|changed|added|performed|launched|spawned)\b/i;
const NEXT_HEADING_RE = /^##\s+next(?:\s+steps)?\s*:?\s*$/i;
const DONE_OR_FAILED_HEADING_RE = /^##\s+(?:done|failed(?:\s+attempts)?)\s*:?\s*$/i;
const TEMPLATE_LEADIN_RE = /\b(?:e\.g\.?|example|template|run)\b/i;
const EXPLICIT_TEMPLATE_LEADIN_RE = /\b(?:e\.g\.?|example|template)\b/i;
const RUN_FOR_EACH_LEADIN_RE = /^\s*(?:(?:[-*+•]|\d+[.)])\s*)?run\s*$/i;
const FOR_EACH_SUFFIX_RE = /^\s*for each\b/i;
const SECTION_HEADING_RE = /^##(?!#)\s+/;
const QUOTE_RE = /"([^"\n]+)"/g;
const BARE_FILE_RE = /^[\w.-]+\.[A-Za-z]\w{0,7}$/;
const ERRORISH_RE = /\w(?:Error|Exception)\b|\b(?:error|errors|failed|failure|cannot|can't|not found|enoent|eacces|panic)\b/i;
const COMMAND_WORDS = new Set([
  "bun", "bunx", "npm", "npx", "pnpm", "yarn", "node", "deno", "git", "gh", "python", "python3", "pip", "pytest", "uv",
  "cargo", "go", "make", "tsc", "eslint", "prettier", "jest", "vitest", "ls", "cat", "rm", "mv", "cp", "mkdir", "curl", "docker",
]);

export function normalizeClaim(s: string): string {
  return s.replaceAll("\\", "/").replace(/\s+/g, " ").trim().toLowerCase();
}

function collectStrings(v: unknown, out: string[]): void {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) collectStrings(x, out);
  else if (typeof v === "object" && v !== null) for (const x of Object.values(v)) collectStrings(x, out);
}

function eventStrings(e: SourceEvent): string[] {
  const out: string[] = [];
  try {
    collectStrings(JSON.parse(e.payload) as unknown, out);
  } catch {
    out.push(e.payload);
  }
  return out;
}

const isSourceEvent = (e: SourceEvent): boolean => SOURCE_PREFIXES.some((p) => e.kind.startsWith(p));

function isGrantEvent(e: SourceEvent): boolean {
  if (GRANT_KINDS.has(e.kind)) return true;
  let p: { humanApprovalId?: unknown; decision?: unknown };
  try {
    p = JSON.parse(e.payload) as typeof p;
  } catch {
    return false;
  }
  if (e.kind === "tool.approved" || e.kind === "ask.resolved") return p.humanApprovalId != null;
  if (e.kind === "approval.answered") return typeof p.decision === "string" && p.decision !== "deny";
  return false;
}

function itemStrings(item: TranscriptItem): string[] {
  const out: string[] = [];
  switch (item.kind) {
    case "user_text":
    case "summary":
    case "prior_context":
    case "note":
      out.push(item.text);
      break;
    case "assistant":
      out.push(item.text);
      collectStrings(item.toolCalls.map((c) => c.args), out);
      break;
    case "tool_result":
      out.push(item.content);
      if (item.masked) collectStrings(item.masked.args, out);
      break;
    case "attachment":
      out.push(item.name);
      break;
  }
  return out;
}

function userYesSentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+|\r?\n/).filter((s) => USER_YES_RE.test(s));
}

export function buildSourcePool(events: readonly SourceEvent[], items: readonly TranscriptItem[]): SourcePool {
  const text: string[] = [];
  const approvals: string[] = [];
  const userApprovals: string[] = [];
  for (const e of events) {
    if (!isSourceEvent(e)) continue;
    const strings = eventStrings(e);
    text.push(...strings);
    if (isGrantEvent(e)) approvals.push(e.kind, ...strings);
  }
  for (const item of items) {
    text.push(...itemStrings(item));
    if (item.kind === "user_text") userApprovals.push(...userYesSentences(item.text).map(normalizeClaim));
  }
  return { text: normalizeClaim(text.join("\n")), approvals: normalizeClaim(approvals.join("\n")), userApprovals };
}

function isCommand(span: string): boolean {
  const first = span.trim().split(/\s+/)[0] ?? "";
  return COMMAND_WORDS.has(first.toLowerCase());
}

interface Claims {
  paths: string[];
  commands: string[];
  errors: string[];
}

export interface ClaimContext {
  inNext?: boolean;
  inDoneOrFailed?: boolean;
}

const WORD_CHAR_RE = /\w/;

function leadInSince(text: string): string {
  let start = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote !== null) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    const apostrophe = c === "'" && WORD_CHAR_RE.test(text[i - 1] ?? "");
    if ((c === '"' || c === "'") && !apostrophe && text.indexOf(c, i + 1) !== -1) {
      quote = c;
      continue;
    }
    if (c === ";") {
      start = i + 1;
    } else if (c === ".") {
      if (WORD_CHAR_RE.test(text[i - 1] ?? "") && WORD_CHAR_RE.test(text[i + 1] ?? "")) continue;
      if (/(?:^|[^\w])(?:e\.g|i\.e)$/i.test(text.slice(0, i))) continue;
      start = i + 1;
    }
  }
  return text.slice(start);
}

export function lineClaims(line: string, context: ClaimContext = {}): Claims {
  const clean = line.replace(URL_RE, " ");
  const executing = EXECUTION_CLAIM_RE.test(line);
  const paths = new Set<string>();
  const commands = new Set<string>();
  const errors = new Set<string>();
  let previousTickEnd = 0;
  for (const m of clean.matchAll(TICK_RE)) {
    const span = m[1]!.trim();
    const tickEnd = m.index + m[0].length;
    if (isCommand(span)) {
      const leadIn = leadInSince(clean.slice(previousTickEnd, m.index));
      const after = clean.slice(tickEnd);
      const templateLeadIn = TEMPLATE_LEADIN_RE.test(leadIn);
      const explicitTemplateLeadIn = EXPLICIT_TEMPLATE_LEADIN_RE.test(leadIn);
      const runForEachLeadIn = RUN_FOR_EACH_LEADIN_RE.test(leadIn) && FOR_EACH_SUFFIX_RE.test(after);
      const placeholderAllowed =
        PLACEHOLDER_RE.test(span) &&
        !executing &&
        (context.inNext === true || templateLeadIn) &&
        (!context.inDoneOrFailed || explicitTemplateLeadIn || runForEachLeadIn);
      if (!placeholderAllowed) commands.add(span);
    }
    else if (BARE_FILE_RE.test(span)) paths.add(span);
    else if (span.length >= 8 && ERRORISH_RE.test(span)) errors.add(span);
    previousTickEnd = tickEnd;
  }
  for (const m of clean.matchAll(QUOTE_RE)) {
    const span = m[1]!.trim();
    if (span.length >= 8 && ERRORISH_RE.test(span) && !isCommand(span)) errors.add(span);
  }
  const outsideCommands = [...commands].reduce((acc, c) => acc.replace(c, " "), clean);
  for (const m of outsideCommands.matchAll(PATH_RE)) paths.add(m[0].replace(/^\.\//, ""));
  return { paths: [...paths], commands: [...commands], errors: [...errors] };
}

const CONTENT_STOP = new Set(["about", "after", "before", "being", "their", "there", "these", "those", "which", "would", "could", "should", "every"]);

function contentWords(line: string): string[] {
  return normalizeClaim(line)
    .split(/[^a-z0-9_./-]+/)
    .map((w) => w.replace(/[./-]+$/, ""))
    .filter((w) => w.length >= 5 && !CONTENT_STOP.has(w) && !GRANT_VOCAB_RE.test(w) && !USER_YES_RE.test(w));
}

function sourcedBy(hay: string, tokens: readonly string[], words: readonly string[], minWords: number): boolean {
  if (hay === "") return false;
  if (tokens.length > 0) return tokens.every((t) => pathSourced(t, hay));
  return words.filter((w) => hay.includes(w)).length >= minWords;
}

function approvalSourced(line: string, claims: Claims, pool: SourcePool): string | null {
  const tokens = [...claims.paths, ...claims.commands];
  const words = contentWords(line);
  if (sourcedBy(pool.approvals, tokens, words, 1)) return null;
  if (pool.userApprovals.some((s) => sourcedBy(s, tokens, words, 2))) return null;
  return pool.approvals === "" && pool.userApprovals.length === 0 ? "no approval in the run log" : "no matching approval";
}

const PATH_TOKEN_CHAR_RE = /[\w@.+\-/:~]/;
const PATH_ROOT_RE = /^(?:[a-z]:\/|~\/|\/{1,2})/i;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const PATH_CONTINUATION_RE = /^(?:[\w@+-]|\.(?=[\w@.+-])|\/[\w@.+-])/;

function pathStartOk(hay: string, at: number, absolute: boolean, single: boolean): boolean {
  if (at === 0) return true;
  const before = hay[at - 1]!;
  if (!PATH_TOKEN_CHAR_RE.test(before)) return true;
  if (absolute || before !== "/") return false;
  if (single) return true;
  let start = at;
  while (start > 0 && PATH_TOKEN_CHAR_RE.test(hay[start - 1]!)) start--;
  const prefix = hay.slice(start, at);
  if (PATH_ROOT_RE.test(prefix)) return true;
  if (URL_SCHEME_RE.test(prefix)) return false;
  return prefix.split("/").filter((p) => p !== "" && p !== ".").length <= 1;
}

function pathSourced(path: string, hay: string): boolean {
  const normalized = normalizeClaim(path);
  const root = normalized.match(PATH_ROOT_RE)?.[0] ?? "";
  const parts = normalized.slice(root.length).split("/").filter((p) => p !== "" && p !== ".");
  if (parts.length === 0) return false;
  const claim = root + parts.join("/");
  for (let at = hay.indexOf(claim); at !== -1; at = hay.indexOf(claim, at + 1)) {
    const absolute = root !== "";
    const after = hay.slice(at + claim.length);
    if (PATH_CONTINUATION_RE.test(after)) continue;
    if (pathStartOk(hay, at, absolute, !absolute && parts.length === 1)) return true;
  }
  return false;
}

function errorSourced(claim: string, hay: string): boolean {
  const parts = claim.split(/\.\.\.|…/);
  if (parts.length === 1) return hay.includes(normalizeClaim(claim));
  const fragments = parts.map(normalizeClaim).filter((f) => f.length >= 8);
  return fragments.length > 0 && fragments.every((f) => hay.includes(f));
}

function checkLine(line: string, pool: SourcePool, inNext: boolean, inDoneOrFailed: boolean): DroppedClaim | null {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith("#")) return null;
  const claims = lineClaims(line, { inNext, inDoneOrFailed });
  const shown = trimmed.slice(0, 200);
  if (isApprovalClaim(line)) {
    const miss = approvalSourced(line, claims, pool);
    if (miss !== null) return { kind: "approval", claim: miss, line: shown };
  }
  const groups: [ClaimKind, string[]][] = [["path", claims.paths], ...(inNext ? [] : [["command", claims.commands] as [ClaimKind, string[]]]), ["error", claims.errors]];
  for (const [kind, list] of groups) {
    const miss = list.find((c) => {
      if (kind === "path") return !pathSourced(c, pool.text);
      if (kind === "error") return !errorSourced(c, pool.text);
      return !pool.text.includes(normalizeClaim(c));
    });
    if (miss !== undefined) return { kind, claim: miss, line: shown };
  }
  return null;
}

export function sourceCheck(summary: string, pool: SourcePool): { text: string; dropped: DroppedClaim[] } {
  const lines = summary.split("\n");
  const dropped: DroppedClaim[] = [];
  const kept: string[] = [];
  let inNext = false;
  let inDoneOrFailed = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (SECTION_HEADING_RE.test(trimmed)) {
      inNext = NEXT_HEADING_RE.test(trimmed);
      inDoneOrFailed = DONE_OR_FAILED_HEADING_RE.test(trimmed);
    }
    const d = checkLine(line, pool, inNext, inDoneOrFailed);
    if (d === null) kept.push(line);
    else dropped.push(d);
  }
  return dropped.length === 0 ? { text: summary, dropped } : { text: kept.join("\n"), dropped };
}
