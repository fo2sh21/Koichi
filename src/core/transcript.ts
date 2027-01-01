import { readDbBlob, storeDbBlob } from "./db-blobs.ts";
import { appendEvent, scrubSecrets, withEventTransaction, type LogEvent } from "./event-log.ts";
import type { SqlDb as Database } from "./sqlite.ts";
import { containsSecretValue } from "./state-dir.ts";
import type { GraphManifestSpec } from "../graph/nodes.ts";
import type { PromptPart } from "../graph/engine/types.ts";
import { programAttribution, readProgramParts, type ProgramPart } from "./program-attribution.ts";

export type ReasoningField = "reasoning_content" | "reasoning" | "thinking" | "redacted_thinking";

/** Provider-opaque values: the scrubber never edits them, or the provider rejects the turn. */
export interface OpaqueFields {
  signature?: string;
  redactedData?: string;
  thoughtSignature?: string;
}

export interface ReasoningBlock {
  field: ReasoningField;
  text: string;
  opaque?: OpaqueFields;
  /** Set when the block held a secret: its text and opaque fields are gone, so the next request needs a rewrite point. */
  dropped?: "secret";
}

export interface TranscriptToolCall {
  id: string;
  idGenerated: boolean;
  name: string;
  args: unknown;
}

export const RAW_STASH_CAP = 200;

export function capRawStash(raw: string): string {
  if (raw.length <= RAW_STASH_CAP) return raw;
  return `${raw.slice(0, RAW_STASH_CAP)}…[+${raw.length - RAW_STASH_CAP} chars]`;
}

export interface MaskedOutput {
  tool: string;
  args: unknown;
  chars: number;
  blobRef: string;
}

export type AssistantBlockKind = "thinking" | "text" | "tool_use";

export type TranscriptItem =
  | { kind: "user_text"; text: string }
  | { kind: "attachment"; name: string; media: "image" | "text"; mime: string; bytes: number; blobRef: string }
  | { kind: "assistant"; text: string; reasoning: ReasoningBlock[]; toolCalls: TranscriptToolCall[]; order?: AssistantBlockKind[] }
  | { kind: "tool_result"; toolCallId: string; ok: boolean; content: string; synthetic?: boolean; masked?: MaskedOutput }
  | { kind: "prior_context"; text: string }
  | { kind: "summary"; text: string }
  | { kind: "note"; text: string };

export type TranscriptRole = "user" | "assistant" | "tool";

/** Never inferred: the compiler maps it to a provider role. */
export type TranscriptSource = "user" | "model" | "tool" | "external" | "harness" | "project_file";

export interface TranscriptEntry {
  source: TranscriptSource;
  item: TranscriptItem;
}

// Injection boundary: only the user's own input may become user_text, so a tool or file can't pose as the user.
const ALLOWED_SOURCES: Record<TranscriptItem["kind"], readonly TranscriptSource[]> = {
  user_text: ["user"],
  attachment: ["user"],
  assistant: ["model", "harness"],
  tool_result: ["tool", "external", "project_file", "harness"],
  prior_context: ["harness"],
  summary: ["harness"],
  note: ["harness"],
};

export function roleOf(item: TranscriptItem): TranscriptRole {
  if (item.kind === "assistant") return "assistant";
  if (item.kind === "tool_result") return "tool";
  return "user";
}

export interface ScrubResult {
  item: TranscriptItem;
  secretFound: boolean;
  reasoningDropped: boolean;
}

function scrubText(s: string, flag: { hit: boolean }): string {
  const tracker = { secretSuspect: false };
  const out = scrubSecrets(s, new WeakSet<object>(), tracker) as string;
  if (tracker.secretSuspect) flag.hit = true;
  return out;
}

/** Run once, before the item is stored or sent. */
export function scrubTranscriptItem(item: TranscriptItem): ScrubResult {
  const flag = { hit: false };
  switch (item.kind) {
    case "assistant": {
      let reasoningDropped = false;
      const reasoning = item.reasoning.map((r): ReasoningBlock => {
        if (r.dropped) return { field: r.field, text: "", dropped: r.dropped };
        // Thinking can't be redacted in place without breaking its signature, so a secret drops the whole block.
        if (containsSecretValue(r.text)) {
          reasoningDropped = true;
          flag.hit = true;
          return { field: r.field, text: "", dropped: "secret" };
        }
        return r.opaque ? { field: r.field, text: r.text, opaque: { ...r.opaque } } : { field: r.field, text: r.text };
      });
      const toolCalls = item.toolCalls.map((c) => {
        const tracker = { secretSuspect: false };
        const args = scrubSecrets(c.args, new WeakSet<object>(), tracker);
        if (tracker.secretSuspect) flag.hit = true;
        return { id: c.id, idGenerated: c.idGenerated, name: c.name, args };
      });
      return {
        item: {
          kind: "assistant",
          text: scrubText(item.text, flag),
          reasoning,
          toolCalls,
          ...(item.order ? { order: [...item.order] } : {}),
        },
        secretFound: flag.hit,
        reasoningDropped,
      };
    }
    case "tool_result":
      return {
        item: { ...item, content: scrubText(item.content, flag) },
        secretFound: flag.hit,
        reasoningDropped: false,
      };
    case "attachment":
      return { item, secretFound: false, reasoningDropped: false };
    default:
      return { item: { ...item, text: scrubText(item.text, flag) }, secretFound: flag.hit, reasoningDropped: false };
  }
}

// Opaque values are hex-encoded in the blob: a random signature can match a secret pattern by chance,
// and the blob store refuses such content. Hex can't match any pattern in SECRET_VALUE_PATTERNS.
const OPAQUE_KEYS = ["signature", "redactedData", "thoughtSignature"] as const;

function toHex(s: string): string {
  return Buffer.from(s, "utf8").toString("hex");
}

function fromHex(h: string): string {
  return Buffer.from(h, "hex").toString("utf8");
}

export function encodeTranscriptItem(item: TranscriptItem): string {
  if (item.kind !== "assistant") return JSON.stringify(item);
  const reasoning = item.reasoning.map((r) => {
    if (!r.opaque) return r;
    const hex: Record<string, string> = {};
    for (const k of OPAQUE_KEYS) if (typeof r.opaque[k] === "string") hex[k] = toHex(r.opaque[k]!);
    const { opaque: _o, ...rest } = r;
    return { ...rest, opaqueHex: hex };
  });
  return JSON.stringify({ ...item, reasoning });
}

export function decodeTranscriptItem(text: string): TranscriptItem {
  const raw = JSON.parse(text) as TranscriptItem;
  if (raw.kind !== "assistant") return raw;
  const blocks = raw.reasoning as (ReasoningBlock & { opaqueHex?: Record<string, string> })[];
  const reasoning = blocks.map((r) => {
    if (!r.opaqueHex) return r;
    const opaque: OpaqueFields = {};
    for (const k of OPAQUE_KEYS) if (typeof r.opaqueHex[k] === "string") opaque[k] = fromHex(r.opaqueHex[k]);
    const { opaqueHex: _h, ...rest } = r;
    return { ...rest, opaque };
  });
  return { ...raw, reasoning } as TranscriptItem;
}

export interface TranscriptItemMeta {
  idx: number;
  role: TranscriptRole;
  itemKind: TranscriptItem["kind"];
  source: TranscriptSource;
  blobRef: string;
  toolCallId?: string;
  toolCallIds?: string[];
  humanText?: string;
  program?: string;
  programText?: string;
  programParts?: ProgramPart[];
}

export interface StoredTranscriptItems {
  items: TranscriptItem[];
  meta: TranscriptItemMeta[];
  secretFound: boolean;
  reasoningDropped: boolean;
}

/** Call inside the event transaction that logs the items, so blobs and events commit together. */
export function ingestTranscriptItems(
  db: Database,
  entries: readonly TranscriptEntry[],
  promptParts?: readonly PromptPart[],
): StoredTranscriptItems {
  for (const { source, item } of entries) {
    if (!ALLOWED_SOURCES[item.kind]?.includes(source)) throw new Error(`transcript item ${item.kind} cannot come from source ${source}`);
    if (item.kind === "attachment" && (!item.name || /[/\\]/.test(item.name) || item.name === "." || item.name === "..")) {
      throw new Error(`attachment name must be a base name: ${item.name}`);
    }
  }
  let human: string | undefined;
  if (promptParts?.some((p) => p.origin === "agent") === true) {
    const text = promptParts
      .filter((p) => p.origin === "human")
      .map((p) => p.text)
      .join("\n\n");
    const scrubbed = scrubTranscriptItem({ kind: "user_text", text }).item;
    human = scrubbed.kind === "user_text" ? scrubbed.text : "";
  }
  const attribution = programAttribution(promptParts, (text) => {
    const scrubbed = scrubTranscriptItem({ kind: "user_text", text }).item;
    return scrubbed.kind === "user_text" ? scrubbed.text : "";
  });
  const out: StoredTranscriptItems = { items: [], meta: [], secretFound: false, reasoningDropped: false };
  entries.forEach(({ source, item: raw }, idx) => {
    const s = scrubTranscriptItem(raw);
    if (s.secretFound) out.secretFound = true;
    if (s.reasoningDropped) out.reasoningDropped = true;
    const blobRef = storeDbBlob(db, encodeTranscriptItem(s.item));
    const meta: TranscriptItemMeta = { idx, role: roleOf(s.item), itemKind: s.item.kind, source, blobRef };
    if (s.item.kind === "tool_result") meta.toolCallId = s.item.toolCallId;
    if (s.item.kind === "assistant" && s.item.toolCalls.length > 0) meta.toolCallIds = s.item.toolCalls.map((c) => c.id);
    if (human !== undefined && s.item.kind === "user_text" && source === "user") meta.humanText = human;
    if (attribution.program !== undefined && s.item.kind === "user_text" && source === "user") {
      meta.program = attribution.program;
      if (attribution.programText !== undefined) meta.programText = attribution.programText;
      if (attribution.programParts !== undefined) meta.programParts = attribution.programParts.map((p) => ({ ...p }));
    }
    out.items.push(s.item);
    out.meta.push(meta);
  });
  return out;
}

function restoreHumanText(db: Database, meta: TranscriptItemMeta[], fromRunId: string): void {
  const wanted = new Set<string>();
  for (const m of meta) {
    if (m.itemKind === "user_text" && m.source === "user") wanted.add(m.blobRef);
  }
  if (wanted.size === 0) return;
  const rows = db
    .query("SELECT payload FROM events WHERE run_id = ? AND actor = 'kernel' AND kind = 'transcript.append' ORDER BY seq")
    .all(fromRunId) as { payload: string }[];
  const human = new Set<string>();
  const found = new Map<string, string>();
  const programs = new Map<string, { program?: string; programText?: string; programParts?: ProgramPart[] }[]>();
  for (const r of rows) {
    let items: unknown;
    try {
      items = (JSON.parse(r.payload) as { items?: unknown }).items;
    } catch {
      continue;
    }
    if (!Array.isArray(items)) continue;
    for (const raw of items) {
      const m = raw as { itemKind?: unknown; source?: unknown; blobRef?: unknown; humanText?: unknown; program?: unknown; programText?: unknown; programParts?: unknown };
      if (m?.itemKind !== "user_text" || m.source !== "user" || typeof m.blobRef !== "string" || !wanted.has(m.blobRef)) continue;
      if (typeof m.humanText === "string") found.set(m.blobRef, m.humanText);
      else human.add(m.blobRef);
      const sent = programs.get(m.blobRef) ?? [];
      const parts = readProgramParts(m.programParts);
      sent.push(
        typeof m.program === "string"
          ? { program: m.program, ...(typeof m.programText === "string" ? { programText: m.programText } : {}), ...(parts !== undefined ? { programParts: parts } : {}) }
          : {},
      );
      programs.set(m.blobRef, sent);
    }
  }
  // The same words can come from a person and from a program, so equal texts are matched in order, newest first.
  for (const m of [...meta].reverse()) {
    if (m.itemKind !== "user_text" || m.source !== "user") continue;
    if (m.humanText === undefined && !human.has(m.blobRef)) {
      const text = found.get(m.blobRef);
      if (text !== undefined) m.humanText = text;
    }
    const old = programs.get(m.blobRef)?.pop();
    if (m.program === undefined && old?.program !== undefined) {
      m.program = old.program;
      if (old.programText !== undefined) m.programText = old.programText;
      if (old.programParts !== undefined) m.programParts = old.programParts.map((p) => ({ ...p }));
    }
  }
}

export function appendTranscript(
  db: Database,
  runId: string,
  entries: readonly TranscriptEntry[],
  fromRunId?: string,
): { event: LogEvent; stored: StoredTranscriptItems } {
  return withEventTransaction(db, () => {
    const stored = ingestTranscriptItems(db, entries);
    if (fromRunId !== undefined) restoreHumanText(db, stored.meta, fromRunId);
    const event = appendEvent(db, runId, "transcript.append", { items: stored.meta }, { actor: "kernel" });
    return { event, stored };
  });
}

export const REWRITE_KINDS = [
  "compaction",
  "fold",
  "supersede",
  "starvation_stub",
  "fallback",
  "repin",
  "tool_amendment",
  "scrub_removal",
  "mask",
  "instruction_update",
  "stale_read",
  "failed_attempt",
] as const;

export type RewriteKind = (typeof REWRITE_KINDS)[number];

export interface TranscriptRef {
  seq: number;
  idx: number;
}

export function rewriteTranscript(
  db: Database,
  runId: string,
  r: { kind: RewriteKind; reason: string; supersedes: readonly TranscriptRef[]; entries: readonly TranscriptEntry[] },
): { event: LogEvent; stored: StoredTranscriptItems } {
  if (!(REWRITE_KINDS as readonly string[]).includes(r.kind as string)) throw new Error(`unknown rewrite kind: ${r.kind}`);
  if (typeof r.reason !== "string" || r.reason.trim() === "") throw new Error("rewrite reason must be a non-empty string");
  return withEventTransaction(db, () => {
    const check = db.query("SELECT 1 AS one FROM proj_transcript WHERE run_id = ? AND seq = ? AND idx = ? AND superseded_by IS NULL");
    for (const ref of r.supersedes) {
      if (!check.get(runId, ref.seq, ref.idx)) {
        throw new Error(`rewrite supersedes a missing or already superseded item: ${ref.seq}:${ref.idx}`);
      }
    }
    const stored = ingestTranscriptItems(db, r.entries);
    const event = appendEvent(
      db,
      runId,
      "transcript.rewrite",
      { kind: r.kind, reason: r.reason, supersedes: r.supersedes, items: stored.meta },
      { actor: "kernel" },
    );
    return { event, stored };
  });
}

export function loadTranscriptItem(db: Database, blobRef: string): TranscriptItem {
  return decodeTranscriptItem(readDbBlob(db, blobRef).toString("utf8"));
}

export const SYNTHETIC_RESULT_TEXT = "no result was recorded for this call (it was dropped, denied or interrupted)";

export interface PairingReport {
  items: TranscriptItem[];
  synthesized: string[];
  droppedOrphans: number;
}

export function collectToolCallIds(items: readonly TranscriptItem[]): Set<string> {
  const ids = new Set<string>();
  for (const item of items) {
    if (item.kind === "assistant") for (const c of item.toolCalls) ids.add(c.id);
    else if (item.kind === "tool_result") ids.add(item.toolCallId);
  }
  return ids;
}

/** A view only: the canonical transcript is never changed. */
export function pairToolResults(items: readonly TranscriptItem[]): PairingReport {
  const out: TranscriptItem[] = [];
  const synthesized: string[] = [];
  let droppedOrphans = 0;
  let i = 0;
  while (i < items.length) {
    const it = items[i];
    if (it.kind === "tool_result") {
      droppedOrphans++;
      i++;
      continue;
    }
    out.push(it);
    i++;
    if (it.kind !== "assistant" || it.toolCalls.length === 0) continue;
    const results = new Map<string, (TranscriptItem & { kind: "tool_result" })[]>();
    const remainingCalls = new Map<string, number>();
    for (const c of it.toolCalls) remainingCalls.set(c.id, (remainingCalls.get(c.id) ?? 0) + 1);
    while (i < items.length && items[i].kind === "tool_result") {
      const r = items[i] as TranscriptItem & { kind: "tool_result" };
      const remaining = remainingCalls.get(r.toolCallId) ?? 0;
      if (remaining > 0) {
        remainingCalls.set(r.toolCallId, remaining - 1);
        const queue = results.get(r.toolCallId);
        if (queue) queue.push(r);
        else results.set(r.toolCallId, [r]);
      } else droppedOrphans++;
      i++;
    }
    for (const c of it.toolCalls) {
      const r = results.get(c.id)?.shift();
      if (r) out.push(r);
      else {
        synthesized.push(c.id);
        out.push({ kind: "tool_result", toolCallId: c.id, ok: false, content: SYNTHETIC_RESULT_TEXT, synthetic: true });
      }
    }
  }
  return { items: out, synthesized, droppedOrphans };
}

export function seedItemsFromV1(manifest: Pick<GraphManifestSpec, "id" | "nodes">, observations: readonly unknown[]): TranscriptItem[] {
  const prompts: string[] = [];
  for (const n of manifest.nodes) {
    const p = (n as { prompt?: unknown }).prompt;
    if (typeof p === "string" && p.trim() !== "" && !prompts.includes(p)) prompts.push(p);
  }
  const items: TranscriptItem[] = [{ kind: "user_text", text: prompts.length > 0 ? prompts.join("\n\n") : `Task: ${manifest.id}` }];
  if (observations.length > 0) {
    items.push({ kind: "prior_context", text: `Earlier work in this run, recorded before the transcript existed:\n${JSON.stringify(observations)}` });
  }
  return items;
}
