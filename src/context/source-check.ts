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
}

export interface SourceEvent {
  kind: string;
  payload: string;
}

const APPROVAL_KINDS = new Set([
  "tool.denied",
  "approval.answered",
  "approval.rejected",
  "grant.recorded",
  "grant.denied",
  "grant.revoked",
  "plan.amendment_approved",
  "policy.always_allow_changed",
  "ask.resolved",
]);

const GRANT_WORDS = String.raw`(?:approv\w*|allow\w*|agree\w*|confirm\w*|okay\w*|ok['’]?d|grant\w*|said yes|accept\w*|authori[sz]\w*|permi\w*|consent\w*|sign(?:ed)?[- ]off)`;
const APPROVAL_RES = [
  new RegExp(String.raw`\b(?:user|owner|human|operator|reviewer|maintainer)s?\b[^.]{0,60}\b${GRANT_WORDS}\b`, "i"),
  /\b(?:was|were|is|are|been|got|has|have|had)\s+(?:been\s+)?(?:approved|authori[sz]ed|permitted|granted|allowed|signed off|okayed)\b/i,
  /\b(?:approval|permission|consent|go-ahead|sign-off)\s+(?:was\s+|is\s+|has been\s+)?(?:given|granted|obtained|received)\b/i,
  /\b(?:with|has|have|got|had)\s+(?:the\s+)?(?:\w+['’]s\s+)?(?:approval|permission|consent|go-ahead|sign-off)\b/i,
];
const isApprovalClaim = (line: string): boolean => APPROVAL_RES.some((re) => re.test(line));
const GRANT_VOCAB_RE = /^(?:approv|authori[sz]|permi|consent|allow|agree|confirm|grant|accept|okay|signed|owner|human|operator|review|maintain)/;
const USER_YES_RE = /\b(?:yes|approve\w*|allow\w*|go ahead|ok|okay|permission|permit\w*|you may|you can|authori[sz]\w*|confirm\w*|sure|fine)\b/i;
const URL_RE = /\b[a-z][\w+.-]*:\/\/\S+/gi;
const PATH_RE = /(?:[A-Za-z]:)?(?:[\w@.+-]+[\\/])+[\w@.+-]*\.[A-Za-z]\w{0,7}\b/g;
const TICK_RE = /`([^`\n]+)`/g;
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

function isApprovalEvent(e: SourceEvent): boolean {
  if (APPROVAL_KINDS.has(e.kind)) return true;
  if (e.kind !== "tool.approved") return false;
  try {
    return (JSON.parse(e.payload) as { humanApprovalId?: unknown }).humanApprovalId != null;
  } catch {
    return false;
  }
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
  for (const e of events) {
    const strings = eventStrings(e);
    text.push(...strings);
    if (isApprovalEvent(e)) approvals.push(e.kind, ...strings);
  }
  for (const item of items) {
    text.push(...itemStrings(item));
    if (item.kind === "user_text") approvals.push(...userYesSentences(item.text));
  }
  return { text: normalizeClaim(text.join("\n")), approvals: normalizeClaim(approvals.join("\n")) };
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

export function lineClaims(line: string): Claims {
  const clean = line.replace(URL_RE, " ");
  const paths = new Set<string>();
  const commands = new Set<string>();
  const errors = new Set<string>();
  for (const m of clean.matchAll(TICK_RE)) {
    const span = m[1]!.trim();
    if (isCommand(span)) commands.add(span);
    else if (BARE_FILE_RE.test(span)) paths.add(span);
    else if (span.length >= 8 && ERRORISH_RE.test(span)) errors.add(span);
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
    .filter((w) => w.length >= 5 && !CONTENT_STOP.has(w) && !GRANT_VOCAB_RE.test(w) && !USER_YES_RE.test(w));
}

function approvalSourced(line: string, claims: Claims, pool: SourcePool): string | null {
  if (pool.approvals === "") return "no approval in the run log";
  const tokens = [...claims.paths, ...claims.commands];
  if (tokens.length > 0) return tokens.find((t) => !pathSourced(t, pool.approvals)) ?? null;
  return contentWords(line).some((w) => pool.approvals.includes(w)) ? null : "no matching approval";
}

function pathSourced(path: string, hay: string): boolean {
  const parts = normalizeClaim(path).split("/").filter((p) => p !== "" && p !== ".");
  const keep = Math.min(2, parts.length);
  for (let i = 0; i <= parts.length - keep; i++) if (hay.includes(parts.slice(i).join("/"))) return true;
  return false;
}

function checkLine(line: string, pool: SourcePool): DroppedClaim | null {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith("#")) return null;
  const claims = lineClaims(line);
  const shown = trimmed.slice(0, 200);
  if (isApprovalClaim(line)) {
    const miss = approvalSourced(line, claims, pool);
    if (miss !== null) return { kind: "approval", claim: miss, line: shown };
  }
  const groups: [ClaimKind, string[]][] = [["path", claims.paths], ["command", claims.commands], ["error", claims.errors]];
  for (const [kind, list] of groups) {
    const miss = list.find((c) => !(kind === "path" ? pathSourced(c, pool.text) : pool.text.includes(normalizeClaim(c))));
    if (miss !== undefined) return { kind, claim: miss, line: shown };
  }
  return null;
}

export function sourceCheck(summary: string, pool: SourcePool): { text: string; dropped: DroppedClaim[] } {
  const lines = summary.split("\n");
  const dropped: DroppedClaim[] = [];
  const kept: string[] = [];
  for (const line of lines) {
    const d = checkLine(line, pool);
    if (d === null) kept.push(line);
    else dropped.push(d);
  }
  return dropped.length === 0 ? { text: summary, dropped } : { text: kept.join("\n"), dropped };
}
