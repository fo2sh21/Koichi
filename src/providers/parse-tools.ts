// Source order is fixed (native, <tool_call>, markers, fenced, bare JSON); the first that yields anything wins.
import type { TranscriptToolCall } from "../core/transcript.ts";
import type { BrokenToolCall, FinishReason, ParsedVia } from "./types.ts";

export const MAX_TOOL_CALL_ID_LENGTH = 64;

// Control characters expand to JSON escapes on disk and in requests; cap the serialized size so an id cannot outgrow a tight output budget.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

function encodedIdBytes(id: string): number {
  return Buffer.byteLength(JSON.stringify(id), "utf8") - 2;
}

function trimEncodedId(id: string, maxBytes: number): string {
  if (encodedIdBytes(id) <= maxBytes) return id;
  let out = "";
  let used = 0;
  for (const ch of id) {
    const bytes = encodedIdBytes(ch);
    if (used + bytes > maxBytes) break;
    out += ch;
    used += bytes;
  }
  return out;
}

export function capToolCallId(id: string): string {
  return trimEncodedId(id.replace(CONTROL_CHARS, "_"), MAX_TOOL_CALL_ID_LENGTH);
}

export interface UsedToolCallIds {
  has(id: string): boolean;
}

function claimToolCallId(base: string, seen: Set<string>, used: UsedToolCallIds, reserved: ReadonlySet<string>): string {
  if (!seen.has(base) && !used.has(base)) {
    seen.add(base);
    return base;
  }
  for (let n = 2; ; n++) {
    const suffix = `_${n}`;
    const prefix = trimEncodedId(base, Math.max(0, MAX_TOOL_CALL_ID_LENGTH - suffix.length));
    const candidate = `${prefix}${suffix}`;
    if (!seen.has(candidate) && !used.has(candidate) && !reserved.has(candidate)) {
      seen.add(candidate);
      return candidate;
    }
  }
}

export interface NativeCall {
  index: number;
  id?: string;
  name?: string;
  args?: unknown;
}

export interface ParseInput {
  content: string;
  reasoningTexts: readonly string[];
  nativeCalls: readonly NativeCall[];
  finishReason: FinishReason;
  toolNames: readonly string[];
  /** Prefix for generated ids; ids only need to be unique within one assistant turn. */
  idPrefix?: string;
  /** Tool call ids already used earlier in the run chain; a colliding candidate gets a suffix. */
  usedIds?: UsedToolCallIds;
}

export interface ParsedCallEntry {
  kind: "call" | "broken";
  idx: number;
  block?: number;
}

export interface ParseResult {
  calls: TranscriptToolCall[];
  broken: BrokenToolCall[];
  parsedVia: ParsedVia;
  /** A call cut off by finish_reason length was dropped. */
  truncatedCall: boolean;
  truncatedCallName?: string;
}

export interface DetailedParseResult extends ParseResult {
  entries: ParsedCallEntry[];
}

type Candidate = { id?: string; name?: unknown; args?: unknown; partial?: boolean; block?: number };

function parseArgs(args: unknown): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (args === undefined || args === null || args === "") return { ok: true, value: {} };
  let v = args;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch (e) {
      return { ok: false, error: `arguments are not valid JSON: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return { ok: false, error: "arguments must be a JSON object" };
  return { ok: true, value: v as Record<string, unknown> };
}

function rawOf(args: unknown): string | undefined {
  if (typeof args === "string") return args;
  if (args === undefined || args === null) return undefined;
  try {
    const s = JSON.stringify(args);
    return typeof s === "string" ? s : undefined;
  } catch {
    return undefined;
  }
}

function fromJsonShape(v: unknown): Candidate | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const fn = typeof o.function === "object" && o.function !== null ? (o.function as Record<string, unknown>) : null;
  const name = fn?.name ?? o.name ?? o.tool;
  if (typeof name !== "string") return null;
  const args = fn ? fn.arguments : (o.arguments ?? o.args ?? o.parameters);
  return { id: typeof o.id === "string" ? o.id : undefined, name, args };
}

function jsonCandidates(text: string): Candidate[] | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  const list = Array.isArray(v) ? v : [v];
  const out: Candidate[] = [];
  for (const item of list) {
    const c = fromJsonShape(item);
    if (!c) return null;
    out.push(c);
  }
  return out.length > 0 ? out : null;
}

/** Calls between explicit markers. An unclosed last marker is a partial call. */
function between(text: string, open: string, close: string): Candidate[] {
  const out: Candidate[] = [];
  let i = text.indexOf(open);
  while (i !== -1) {
    const start = i + open.length;
    const end = text.indexOf(close, start);
    const body = (end === -1 ? text.slice(start) : text.slice(start, end)).trim();
    if (end === -1) {
      out.push({ partial: true, ...(jsonCandidates(body)?.[0] ?? {}) });
      break;
    }
    const cs = jsonCandidates(body);
    if (cs) out.push(...cs);
    else out.push({ name: undefined, args: body });
    i = text.indexOf(open, end + close.length);
  }
  return out;
}

const FENCE = /```(?:json)?\s*\n([\s\S]*?)```/g;

export function parseToolCallsDetailed(input: ParseInput): DetailedParseResult {
  const prefix = input.idPrefix ?? "gen";
  const truncated = input.finishReason === "length";
  const known = new Set(input.toolNames);

  let via: ParsedVia = "none";
  let cands: Candidate[] = [];
  if (input.nativeCalls.length > 0) {
    via = "native";
    cands = [...input.nativeCalls].sort((a, b) => a.index - b.index).map((c) => ({ id: c.id, name: c.name, args: c.args, block: c.index }));
  } else if (input.content.includes("<tool_call>")) {
    via = "xml_content";
    cands = between(input.content, "<tool_call>", "</tool_call>");
  } else if (input.reasoningTexts.some((t) => t.includes("<tool_call>"))) {
    via = "xml_reasoning";
    cands = input.reasoningTexts.flatMap((t) => between(t, "<tool_call>", "</tool_call>"));
  } else if (input.content.includes("[TOOL_REQUEST]")) {
    via = "tool_request";
    cands = between(input.content, "[TOOL_REQUEST]", "[END_TOOL_REQUEST]");
  } else {
    // The JSON fallbacks only fire for a tool the request offered, so a JSON answer stays an answer.
    const fenced = [...input.content.matchAll(FENCE)].flatMap((m) => jsonCandidates(m[1].trim()) ?? []);
    if (fenced.length > 0 && fenced.every((c) => typeof c.name === "string" && known.has(c.name))) {
      via = "fenced_json";
      cands = fenced;
    } else {
      const bare = jsonCandidates(input.content.trim());
      if (bare && bare.every((c) => typeof c.name === "string" && known.has(c.name))) {
        via = "bare_json";
        cands = bare;
      }
    }
  }

  const calls: TranscriptToolCall[] = [];
  const broken: BrokenToolCall[] = [];
  const entries: ParsedCallEntry[] = [];
  const seenIds = new Set<string>();
  const usedIds: UsedToolCallIds = input.usedIds ?? new Set<string>();
  const baseIds = cands.map((c, i) => capToolCallId(c.id && c.id.length > 0 ? c.id : `${prefix}_${i}`));
  const reservedIds = new Set(baseIds);
  let truncatedCall = false;
  let truncatedCallName: string | undefined;
  cands.forEach((c, i) => {
    const isLast = i === cands.length - 1;
    const supplied = c.id && c.id.length > 0 ? c.id : undefined;
    const id = claimToolCallId(baseIds[i]!, seenIds, usedIds, reservedIds);
    const idGenerated = supplied === undefined;
    const args = parseArgs(c.args);
    if (truncated && isLast && (c.partial || !args.ok || typeof c.name !== "string")) {
      truncatedCall = true;
      if (typeof c.name === "string" && known.has(c.name)) truncatedCallName = c.name;
      return;
    }
    const blockPart = c.block !== undefined ? { block: c.block } : {};
    const raw = rawOf(c.args);
    const stashPart = raw !== undefined ? { raw } : {};
    const truncPart = truncated ? { truncated: true } : {};
    if (typeof c.name !== "string" || c.name.length === 0) {
      entries.push({ kind: "broken", idx: broken.length, ...blockPart });
      broken.push({ id, idGenerated, error: "tool call has no function name", ...stashPart, ...truncPart });
      return;
    }
    if (!args.ok) {
      entries.push({ kind: "broken", idx: broken.length, ...blockPart });
      broken.push({ id, idGenerated, name: c.name, error: args.error, ...stashPart, ...truncPart });
      return;
    }
    entries.push({ kind: "call", idx: calls.length, ...blockPart });
    calls.push({ id, idGenerated, name: c.name, args: args.value });
  });
  return { calls, broken, parsedVia: via, truncatedCall, ...(truncatedCallName !== undefined ? { truncatedCallName } : {}), entries };
}

export function parseToolCalls(input: ParseInput): ParseResult {
  const { calls, broken, parsedVia, truncatedCall } = parseToolCallsDetailed(input);
  return { calls, broken, parsedVia, truncatedCall };
}
