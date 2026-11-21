import { deepFreeze } from "../core/freeze.ts";
import { pairToolResults, type AssistantBlockKind, type ReasoningBlock, type TranscriptItem, type TranscriptToolCall } from "../core/transcript.ts";
import type { CompiledRequest } from "../providers/types.ts";
import type { CompileOptions, PinnedPrefix } from "./compiler.ts";
import { escapeMarkers, harnessNote } from "./markers.ts";

const EPHEMERAL = { type: "ephemeral" } as const;
const NO_VISIBLE_REPLY = "[no visible reply]";

type Block = Record<string, unknown>;
type CacheKey = `anthropic:${0 | 1}:${0 | 1}`;

// Cached blocks are shared across turns and frozen so an in-place edit cannot corrupt later requests.
const blockCache = new WeakMap<TranscriptItem, Partial<Record<CacheKey, readonly Block[]>>>();

function reasoningBlock(r: ReasoningBlock, stripThinking: boolean): Block | null {
  if (stripThinking || r.dropped) return null;
  if (r.field === "thinking") {
    const sig = r.opaque?.signature;
    if (typeof sig !== "string" || sig === "") return null;
    return { type: "thinking", thinking: r.text, signature: sig };
  }
  if (r.field === "redacted_thinking") {
    const data = r.opaque?.redactedData;
    if (typeof data !== "string") return null;
    return { type: "redacted_thinking", data };
  }
  return null;
}

function toolUseBlock(c: TranscriptToolCall): Block {
  const input = typeof c.args === "object" && c.args !== null && !Array.isArray(c.args) ? c.args : {};
  return { type: "tool_use", id: c.id, name: c.name, input };
}

function isConsistentOrder(
  order: readonly AssistantBlockKind[] | undefined,
  item: TranscriptItem & { kind: "assistant" },
): order is readonly AssistantBlockKind[] {
  if (!order) return false;
  let thinking = 0;
  let text = 0;
  let toolUse = 0;
  for (const kind of order) {
    if (kind === "thinking") thinking++;
    else if (kind === "text") text++;
    else if (kind === "tool_use") toolUse++;
    else return false;
  }
  return thinking === item.reasoning.length && text === (item.text !== "" ? 1 : 0) && toolUse === item.toolCalls.length;
}

function assistantBlocks(item: TranscriptItem & { kind: "assistant" }, stripThinking: boolean): Block[] {
  const blocks: Block[] = [];
  if (isConsistentOrder(item.order, item)) {
    let rIdx = 0;
    let cIdx = 0;
    let textEmitted = false;
    for (const kind of item.order) {
      if (kind === "thinking") {
        const blk = reasoningBlock(item.reasoning[rIdx++]!, stripThinking);
        if (blk) blocks.push(blk);
      } else if (kind === "text") {
        if (!textEmitted && item.text !== "") {
          textEmitted = true;
          blocks.push({ type: "text", text: item.text });
        }
      } else {
        blocks.push(toolUseBlock(item.toolCalls[cIdx++]!));
      }
    }
  } else {
    for (const r of item.reasoning) {
      const blk = reasoningBlock(r, stripThinking);
      if (blk) blocks.push(blk);
    }
    if (item.text !== "") blocks.push({ type: "text", text: item.text });
    for (const c of item.toolCalls) blocks.push(toolUseBlock(c));
  }
  if (blocks.length === 0 && item.reasoning.length > 0 && (stripThinking || item.reasoning.some((r) => Boolean(r.dropped)))) {
    blocks.push({ type: "text", text: NO_VISIBLE_REPLY });
  }
  return blocks;
}

function attachmentBlocks(
  item: TranscriptItem & { kind: "attachment" },
  imageInput: boolean,
  attachments: ReadonlyMap<string, Buffer> | undefined,
): Block[] {
  const safeName = escapeMarkers(item.name);
  if (item.media === "image" && !imageInput) {
    return [{ type: "text", text: harnessNote(`The image "${safeName}" was attached, but this model can't read images. Ask the user if it matters.`) }];
  }
  const blob = attachments?.get(item.blobRef);
  if (!blob) {
    throw new Error(`missing attachment blob for ${item.name} (${item.blobRef})`);
  }
  if (item.media === "image") {
    return [
      { type: "text", text: `Attached image: ${safeName}` },
      { type: "image", source: { type: "base64", media_type: item.mime, data: blob.toString("base64") } },
    ];
  }
  return [{ type: "text", text: `Attached file ${safeName} (${escapeMarkers(item.mime)}):\n${escapeMarkers(blob.toString("utf8"))}` }];
}

function toBlocks(
  item: TranscriptItem,
  imageInput: boolean,
  stripThinking: boolean,
  attachments: ReadonlyMap<string, Buffer> | undefined,
): Block[] {
  switch (item.kind) {
    case "assistant":
      return assistantBlocks(item, stripThinking);
    case "tool_result":
      return [{
        type: "tool_result",
        tool_use_id: item.toolCallId,
        content: escapeMarkers(item.content),
        ...(item.ok ? {} : { is_error: true }),
      }];
    case "note":
      return [{ type: "text", text: harnessNote(item.text) }];
    case "attachment":
      return attachmentBlocks(item, imageInput, attachments);
    default:
      return [{ type: "text", text: escapeMarkers(item.text) }];
  }
}

function cachedBlocks(
  item: TranscriptItem,
  imageInput: boolean,
  stripThinking: boolean,
  attachments: ReadonlyMap<string, Buffer> | undefined,
): readonly Block[] {
  const key: CacheKey = `anthropic:${imageInput ? 1 : 0}:${stripThinking ? 1 : 0}`;
  let byKey = blockCache.get(item);
  if (!byKey) {
    byKey = Object.create(null) as Partial<Record<CacheKey, readonly Block[]>>;
    blockCache.set(item, byKey);
  }
  let blocks = byKey[key];
  if (!blocks) {
    blocks = deepFreeze(toBlocks(item, imageInput, stripThinking, attachments));
    byKey[key] = blocks;
  }
  return blocks;
}

export function compileAnthropic(prefixBytes: string, transcript: readonly TranscriptItem[], o: CompileOptions): CompiledRequest {
  const prefix = JSON.parse(prefixBytes) as PinnedPrefix;
  const paired = pairToolResults(transcript).items;
  const imageInput = o.imageInput ?? o.profile?.imageInput ?? false;

  // Anthropic only accepts thinking removed as a leading run, so any reasoning it cannot accept strips that item and all earlier ones.
  let stripBeforeOrAt = -1;
  for (let i = 0; i < paired.length; i++) {
    const it = paired[i]!;
    if (it.kind === "assistant" && it.reasoning.some((r) => reasoningBlock(r, false) === null)) {
      stripBeforeOrAt = i;
    }
  }

  const rawStrip = o.stripThinkingBefore ?? 0;
  const stripCount = Number.isFinite(rawStrip) && rawStrip > 0 ? Math.min(transcript.length, Math.floor(rawStrip)) : 0;
  const stripBeforeItems = stripCount > 0 ? new Set(transcript.slice(0, stripCount)) : null;

  const messages: Block[] = [];
  let pendingToolResults: Block[] = [];
  const flushToolResults = (): void => {
    if (pendingToolResults.length > 0) {
      messages.push({ role: "user", content: pendingToolResults });
      pendingToolResults = [];
    }
  };

  for (let i = 0; i < paired.length; i++) {
    const item = paired[i]!;
    const stripThinking =
      item.kind === "assistant" && (i <= stripBeforeOrAt || (stripBeforeItems !== null && stripBeforeItems.has(item)));
    const blocks = cachedBlocks(item, imageInput, stripThinking, o.attachments);
    if (item.kind === "tool_result") {
      pendingToolResults.push(...blocks);
      continue;
    }
    flushToolResults();
    if (item.kind === "assistant") {
      if (blocks.length > 0) messages.push({ role: "assistant", content: blocks });
    } else {
      messages.push({ role: "user", content: blocks });
    }
  }
  flushToolResults();

  const body: Record<string, unknown> = {};
  const model = o.model ?? o.profile?.defaultModel;
  if (model) body.model = model;
  body.max_tokens = o.profile?.maxOutputTokens ?? 64000;
  body.system = [{ type: "text", text: prefix.system, cache_control: EPHEMERAL }];
  if (prefix.tools.length > 0) {
    body.tools = prefix.tools.map((t, i) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters,
      ...(i === prefix.tools.length - 1 ? { cache_control: EPHEMERAL } : {}),
    }));
  }
  if (typeof o.tail === "string" && o.tail !== "") {
    const tailBlock = { type: "text", text: harnessNote(o.tail) };
    const last = messages[messages.length - 1] as { role?: unknown; content?: unknown } | undefined;
    if (last && last.role === "user" && Array.isArray(last.content)) {
      messages[messages.length - 1] = { role: "user", content: [...(last.content as Block[]), tailBlock] };
    } else {
      messages.push({ role: "user", content: [tailBlock] });
    }
  }
  body.messages = messages;
  body.cache_control = EPHEMERAL;
  if (o.profile?.effort) body.output_config = { effort: o.profile.effort };
  if (o.profile?.streaming) body.stream = true;
  return { body, toolNames: prefix.tools.map((t) => t.function.name) };
}
