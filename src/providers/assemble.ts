// One model.response per completed response, never per token.
import type { AssistantBlockKind, OpaqueFields, ReasoningBlock, ReasoningField, TranscriptItem, TranscriptToolCall } from "../core/transcript.ts";
import { capRawStash } from "../core/transcript.ts";
import { parseToolCallsDetailed, type NativeCall, type UsedToolCallIds } from "./parse-tools.ts";
import type { AssembledResponse, BrokenToolCall, CallOrderEntry, FallbackHop, FinishReason, HealCause, StreamEvent, StubControl, Usage } from "./types.ts";

export interface AssembleOptions {
  toolNames: readonly string[];
  idPrefix?: string;
  usedIds?: UsedToolCallIds;
  onDelta?: (e: StreamEvent) => void;
}

interface IndexedReasoning {
  field: ReasoningField;
  text: string;
  signature?: string;
  redactedData?: string;
}

function buildOrder(
  sortedReasoning: readonly [number, IndexedReasoning][],
  unindexedReasoningCount: number,
  firstTextBlock: number | undefined,
  hasText: boolean,
  toolBlocks: readonly (number | undefined)[],
): AssistantBlockKind[] {
  const slots: { key: number; seq: number; kind: AssistantBlockKind }[] = [];
  for (const [blk] of sortedReasoning) slots.push({ key: blk, seq: 0, kind: "thinking" });
  for (let i = 0; i < unindexedReasoningCount; i++) slots.push({ key: Number.MAX_SAFE_INTEGER, seq: 0, kind: "thinking" });
  if (firstTextBlock !== undefined && hasText) slots.push({ key: firstTextBlock, seq: 1, kind: "text" });
  for (const blk of toolBlocks) slots.push({ key: blk ?? Number.MAX_SAFE_INTEGER, seq: 2, kind: "tool_use" });
  slots.sort((a, b) => a.key - b.key || a.seq - b.seq);
  return slots.map((s) => s.kind);
}

export function buildAssistantItem(resp: AssembledResponse): TranscriptItem & { kind: "assistant" } {
  const echo = (b: BrokenToolCall): TranscriptToolCall => ({
    id: b.id,
    idGenerated: b.idGenerated,
    name: b.name ?? "unknown",
    args: b.raw !== undefined && b.raw !== "" ? { raw: capRawStash(b.raw) } : {},
  });
  if (resp.assistantLayout) {
    const toolCalls = resp.assistantLayout.calls.map((c) =>
      c.kind === "call" ? resp.toolCalls[c.idx]! : echo(resp.brokenCalls[c.idx]!),
    );
    return {
      kind: "assistant",
      text: resp.text,
      reasoning: resp.reasoning,
      toolCalls,
      order: [...resp.assistantLayout.order],
    };
  }
  const echoedBroken = resp.brokenCalls.map(echo);
  const toolCalls = [...resp.toolCalls, ...echoedBroken];
  if (!resp.order) {
    return { kind: "assistant", text: resp.text, reasoning: resp.reasoning, toolCalls };
  }
  const order: AssistantBlockKind[] = [...resp.order, ...echoedBroken.map((): AssistantBlockKind => "tool_use")];
  return { kind: "assistant", text: resp.text, reasoning: resp.reasoning, toolCalls, order };
}

export async function assembleResponse(stream: AsyncIterable<StreamEvent>, opts: AssembleOptions): Promise<AssembledResponse> {
  let text = "";
  let firstTextBlock: number | undefined;
  let hasBlockIndices = false;
  // Insertion order is the order fields first appeared; an empty field still counts (passback keeps empty blocks).
  const unindexedReasoning = new Map<ReasoningField, string>();
  const indexedReasoning = new Map<number, IndexedReasoning>();
  const native = new Map<number, NativeCall & { argText: string; argObj?: unknown }>();
  let finish: FinishReason | undefined;
  let usage: Usage | undefined;
  let error: AssembledResponse["error"];
  let stubControl: StubControl | undefined;
  const degraded: HealCause[] = [];
  const fallbacks: FallbackHop[] = [];

  for await (const e of stream) {
    opts.onDelta?.(e);
    switch (e.type) {
      case "text":
        text += e.delta;
        if (e.block !== undefined) {
          hasBlockIndices = true;
          if (firstTextBlock === undefined || e.block < firstTextBlock) firstTextBlock = e.block;
        }
        break;
      case "reasoning":
        if (e.block !== undefined) {
          hasBlockIndices = true;
          const cur = indexedReasoning.get(e.block) ?? { field: e.field, text: "" };
          cur.text += e.delta;
          if (e.signature !== undefined && e.signature !== "") cur.signature = (cur.signature ?? "") + e.signature;
          if (e.redactedData !== undefined) cur.redactedData = (cur.redactedData ?? "") + e.redactedData;
          indexedReasoning.set(e.block, cur);
        } else {
          unindexedReasoning.set(e.field, (unindexedReasoning.get(e.field) ?? "") + e.delta);
        }
        break;
      case "tool_call": {
        const cur = native.get(e.index) ?? { index: e.index, argText: "" };
        if (e.id) cur.id = e.id;
        if (e.name) cur.name = (cur.name ?? "") + e.name;
        if (e.argsDelta) cur.argText += e.argsDelta;
        if (e.args !== undefined) cur.argObj = e.args;
        native.set(e.index, cur);
        break;
      }
      case "usage":
        usage = e.usage;
        break;
      case "finish":
        finish = e.reason;
        break;
      case "error":
        error = e;
        break;
      case "stub_control":
        stubControl = { ...stubControl, ...e.control };
        break;
      case "degraded":
        degraded.push(e.cause);
        break;
      case "fallback": {
        const { type: _type, ...hop } = e;
        fallbacks.push(hop);
        break;
      }
    }
  }

  const sortedReasoning = [...indexedReasoning.entries()].sort((a, b) => a[0] - b[0]);
  const blocks: ReasoningBlock[] = [
    ...sortedReasoning.map(([, b]) => {
      const opaque: OpaqueFields = {};
      if (b.signature !== undefined && b.signature !== "") opaque.signature = b.signature;
      if (b.redactedData !== undefined) opaque.redactedData = b.redactedData;
      return Object.keys(opaque).length > 0 ? { field: b.field, text: b.text, opaque } : { field: b.field, text: b.text };
    }),
    ...[...unindexedReasoning].map(([field, t]) => ({ field, text: t })),
  ];

  if (error) {
    return { text, reasoning: blocks, toolCalls: [], brokenCalls: [], finishReason: finish ?? "other", truncated: false, usage, parsedVia: "none", degraded, fallbacks, error, ...(stubControl ? { stubControl } : {}) };
  }
  const finishReason = finish ?? "other";
  const nativeCalls: NativeCall[] = [...native.values()].map((c) => ({
    index: c.index,
    id: c.id,
    name: c.name,
    args: c.argObj !== undefined ? c.argObj : c.argText,
  }));
  const parsed = parseToolCallsDetailed({
    content: text,
    reasoningTexts: blocks.map((b) => b.text),
    nativeCalls,
    finishReason,
    toolNames: opts.toolNames,
    idPrefix: opts.idPrefix,
    usedIds: opts.usedIds,
  });
  const callBlocks = parsed.entries.filter((e) => e.kind === "call").map((e) => e.block);
  const order = hasBlockIndices ? buildOrder(sortedReasoning, unindexedReasoning.size, firstTextBlock, text !== "", callBlocks) : undefined;
  let assistantLayout: AssembledResponse["assistantLayout"];
  if (hasBlockIndices && parsed.broken.length > 0) {
    const orderedEntries = [...parsed.entries].sort((a, b) => (a.block ?? Number.MAX_SAFE_INTEGER) - (b.block ?? Number.MAX_SAFE_INTEGER));
    const calls: CallOrderEntry[] = orderedEntries.map((e) => ({ kind: e.kind, idx: e.idx }));
    const fullOrder = buildOrder(
      sortedReasoning,
      unindexedReasoning.size,
      firstTextBlock,
      text !== "",
      orderedEntries.map((e) => e.block),
    );
    assistantLayout = { calls, order: fullOrder };
  }
  return {
    text,
    reasoning: blocks,
    toolCalls: parsed.calls,
    brokenCalls: parsed.broken,
    ...(order ? { order } : {}),
    ...(assistantLayout ? { assistantLayout } : {}),
    finishReason,
    truncated: finishReason === "length",
    ...(parsed.truncatedCall ? { cutCall: parsed.truncatedCallName !== undefined ? { name: parsed.truncatedCallName } : {} } : {}),
    usage,
    parsedVia: parsed.parsedVia,
    degraded,
    fallbacks,
    ...(stubControl ? { stubControl } : {}),
  };
}
