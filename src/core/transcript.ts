/**
 * M1.1 canonical transcript: item types, scrub-at-ingestion, blob encoding, pairing/repair, and the
 * one-time seed for runs paused under M0 code. Pure library code; the loop is wired to it in M1.2.
 */
import { scrubSecrets } from "./event-log.ts";
import { containsSecretValue, readBlob, storeBlob } from "./state-dir.ts";
import type { GraphManifestSpec } from "../graph/nodes.ts";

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

export type TranscriptItem =
  | { kind: "user_text"; text: string }
  | { kind: "assistant"; text: string; reasoning: ReasoningBlock[]; toolCalls: TranscriptToolCall[] }
  | { kind: "tool_result"; toolCallId: string; ok: boolean; content: string; synthetic?: boolean }
  | { kind: "prior_context"; text: string }
  | { kind: "summary"; text: string }
  | { kind: "note"; text: string };

export type TranscriptRole = "user" | "assistant" | "tool";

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

/** Scrubs one item as it enters the transcript. Run once, before the item is stored or sent. */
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
        item: { kind: "assistant", text: scrubText(item.text, flag), reasoning, toolCalls },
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
    default:
      return { item: { ...item, text: scrubText(item.text, flag) }, secretFound: flag.hit, reasoningDropped: false };
  }
}

// Opaque values are hex-encoded in the blob: a random signature can match a secret pattern by chance,
// and storeBlob refuses such content. Hex can't match any pattern in SECRET_VALUE_PATTERNS.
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

/** Per-item metadata an event payload carries, so projections never need to read blobs. */
export interface TranscriptItemMeta {
  idx: number;
  role: TranscriptRole;
  itemKind: TranscriptItem["kind"];
  blobRef: string;
  toolCallId?: string;
  toolCallIds?: string[];
}

export interface StoredTranscriptItems {
  items: TranscriptItem[];
  meta: TranscriptItemMeta[];
  secretFound: boolean;
  reasoningDropped: boolean;
}

/**
 * The single ingestion point: scrub, then store each item as a blob. Call it before the event
 * transaction (withEventTransaction may re-run its body, which must only touch the database).
 */
export function ingestTranscriptItems(stateDir: string | undefined, items: readonly TranscriptItem[]): StoredTranscriptItems {
  const out: StoredTranscriptItems = { items: [], meta: [], secretFound: false, reasoningDropped: false };
  items.forEach((raw, idx) => {
    const s = scrubTranscriptItem(raw);
    if (s.secretFound) out.secretFound = true;
    if (s.reasoningDropped) out.reasoningDropped = true;
    const blobRef = storeBlob(stateDir, encodeTranscriptItem(s.item));
    const meta: TranscriptItemMeta = { idx, role: roleOf(s.item), itemKind: s.item.kind, blobRef };
    if (s.item.kind === "tool_result") meta.toolCallId = s.item.toolCallId;
    if (s.item.kind === "assistant" && s.item.toolCalls.length > 0) meta.toolCallIds = s.item.toolCalls.map((c) => c.id);
    out.items.push(s.item);
    out.meta.push(meta);
  });
  return out;
}

export function loadTranscriptItem(stateDir: string | undefined, blobRef: string): TranscriptItem {
  return decodeTranscriptItem(readBlob(stateDir, blobRef).toString("utf8"));
}

export const SYNTHETIC_RESULT_TEXT = "no result was recorded for this call (it was dropped, denied or interrupted)";

export interface PairingReport {
  items: TranscriptItem[];
  synthesized: string[];
  droppedOrphans: number;
}

/**
 * Outbound projection: every tool call gets exactly one result, placed right after its assistant turn
 * in call order; a missing one is synthesized as ok:false; orphan and duplicate results are dropped.
 * The canonical transcript is never changed, only this view of it.
 */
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
    const results = new Map<string, TranscriptItem & { kind: "tool_result" }>();
    while (i < items.length && items[i].kind === "tool_result") {
      const r = items[i] as TranscriptItem & { kind: "tool_result" };
      if (it.toolCalls.some((c) => c.id === r.toolCallId) && !results.has(r.toolCallId)) results.set(r.toolCallId, r);
      else droppedOrphans++;
      i++;
    }
    for (const c of it.toolCalls) {
      const r = results.get(c.id);
      if (r) out.push(r);
      else {
        synthesized.push(c.id);
        out.push({ kind: "tool_result", toolCallId: c.id, ok: false, content: SYNTHETIC_RESULT_TEXT, synthetic: true });
      }
    }
  }
  return { items: out, synthesized, droppedOrphans };
}

/**
 * Items for a run paused under M0 code (PersistedGraphState v1: observations, no transcript): the task
 * prompt becomes the first user item and the saved observations one prior-context item. Logged once
 * as transcript.seeded when M1.2 wires resume to it.
 */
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
