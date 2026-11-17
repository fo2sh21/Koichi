/**
 * Fault-tolerant tool-call parser (order agreed after doc 40): native tool_calls → <tool_call> in
 * content, then in reasoning → [TOOL_REQUEST]…[END_TOOL_REQUEST] → fenced JSON → bare JSON.
 * The first source that yields anything wins; later ones are not consulted.
 */
import type { TranscriptToolCall } from "../core/transcript.ts";
import type { BrokenToolCall, FinishReason, ParsedVia } from "./types.ts";

export interface NativeCall {
  index: number;
  id?: string;
  name?: string;
  /** A JSON string as streamed, or an object when the provider already parsed it. */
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
}

export interface ParseResult {
  calls: TranscriptToolCall[];
  broken: BrokenToolCall[];
  parsedVia: ParsedVia;
  /** A call cut off by finish_reason length was dropped. */
  truncatedCall: boolean;
}

type Candidate = { id?: string; name?: unknown; args?: unknown; partial?: boolean };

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

/** Accepts {name, arguments|args|parameters}, {tool, args} and {function: {name, arguments}}. */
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

export function parseToolCalls(input: ParseInput): ParseResult {
  const prefix = input.idPrefix ?? "gen";
  const truncated = input.finishReason === "length";
  const known = new Set(input.toolNames);

  let via: ParsedVia = "none";
  let cands: Candidate[] = [];
  if (input.nativeCalls.length > 0) {
    via = "native";
    cands = [...input.nativeCalls].sort((a, b) => a.index - b.index).map((c) => ({ id: c.id, name: c.name, args: c.args }));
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
  let truncatedCall = false;
  cands.forEach((c, i) => {
    const isLast = i === cands.length - 1;
    const id = c.id && c.id.length > 0 ? c.id : `${prefix}_${i}`;
    const idGenerated = !(c.id && c.id.length > 0);
    const args = parseArgs(c.args);
    if (truncated && isLast && (c.partial || !args.ok || typeof c.name !== "string")) {
      truncatedCall = true;
      return;
    }
    if (typeof c.name !== "string" || c.name.length === 0) {
      broken.push({ id, idGenerated, error: "tool call has no function name" });
      return;
    }
    if (!args.ok) {
      broken.push({ id, idGenerated, name: c.name, error: args.error });
      return;
    }
    calls.push({ id, idGenerated, name: c.name, args: args.value });
  });
  return { calls, broken, parsedVia: via, truncatedCall };
}
