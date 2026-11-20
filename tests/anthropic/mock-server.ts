import { checkAppendOnly, type AppendOnlyResult } from "../../src/context/append-only.ts";
import { canonicalJson } from "../../src/core/jcs.ts";
import { sha256Hex } from "../../src/core/state-dir.ts";

export type MockBlockSpec =
  | { type: "thinking"; thinking: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

export interface MockTurnSpec {
  blocks: MockBlockSpec[];
  stopReason?: string;
  usage?: {
    input_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
    output_tokens?: number;
  };
  model?: string;
  split?: number;
}

export interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
  rawBody: string;
  body: Record<string, unknown>;
  status: number;
  isSummary: boolean;
}

interface ProducedTurn {
  blocks: Record<string, unknown>[];
  thinkingBlocks: Record<string, unknown>[];
  nonThinkingBlocks: Record<string, unknown>[];
}

export interface AnthropicMockServer {
  fetchImpl: typeof fetch;
  requests: RecordedRequest[];
  acceptedBodies: Record<string, unknown>[];
  checkAllAppendOnly: (from?: number, to?: number) => AppendOnlyResult;
  isMessagesBytePrefix: (prevAcceptedIdx: number, nextAcceptedIdx: number) => boolean;
}

const FORBIDDEN_KEYS = ["thinking", "tool_choice", "temperature", "top_p", "top_k"] as const;
const SUMMARY_INSTRUCTION_MARKER = "Stop working on the task. Write a summary of the conversation so far";
const SUMMARY_BASE_MARKER = "(This summary replaces events ";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isThinking = (b: Record<string, unknown>): boolean => b.type === "thinking" || b.type === "redacted_thinking";

function errorResponse(message: string, status = 400): Response {
  return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sigMismatch(msgIdx: number, blkIdx: number): Response {
  return errorResponse(
    `messages.${msgIdx}.content.${blkIdx}: Invalid \`signature\` in \`thinking\` block. The block is bound to a different conversation.`,
  );
}

function prefixSignature(body: Record<string, unknown>, messagesBefore: readonly unknown[]): string {
  return `sig:${sha256Hex(canonicalJson({ system: body.system, tools: body.tools, messages: messagesBefore }))}`;
}

function messageTexts(msg: Record<string, unknown>): string[] {
  if (!Array.isArray(msg.content)) return [];
  const out: string[] = [];
  for (const b of msg.content) {
    if (isObj(b) && b.type === "text" && typeof b.text === "string") out.push(b.text);
  }
  return out;
}

function isSyntheticHfileTurn(blocks: readonly Record<string, unknown>[], knownToolIds: ReadonlySet<string>): boolean {
  if (blocks.some(isThinking)) return false;
  const uses = blocks.filter((b) => b.type === "tool_use");
  return uses.length > 0 && uses.every((u) => typeof u.id === "string" && u.id.startsWith("hfile") && !knownToolIds.has(u.id));
}

function validateToolPairing(messages: readonly unknown[]): Response | null {
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!isObj(msg) || (msg.role !== "user" && msg.role !== "assistant") || !Array.isArray(msg.content)) {
      return errorResponse(`messages.${i}: invalid message shape`);
    }
    if (msg.role !== "assistant") continue;
    const toolUseIds: string[] = [];
    for (const blk of msg.content) {
      if (isObj(blk) && blk.type === "tool_use" && typeof blk.id === "string") toolUseIds.push(blk.id);
    }
    if (toolUseIds.length === 0) continue;
    const next = messages[i + 1];
    if (!isObj(next) || next.role !== "user" || !Array.isArray(next.content)) {
      return errorResponse(`messages.${i}: tool_use ids were found without tool_result blocks immediately after: ${toolUseIds.join(", ")}`);
    }
    const resultIds = new Set<string>();
    for (const blk of next.content) {
      if (isObj(blk) && blk.type === "tool_result" && typeof blk.tool_use_id === "string") resultIds.add(blk.tool_use_id);
    }
    const missing = toolUseIds.filter((id) => !resultIds.has(id));
    if (missing.length > 0) {
      return errorResponse(`messages.${i}: tool_use ids were found without tool_result blocks immediately after: ${missing.join(", ")}`);
    }
    for (let k = i + 2; k < messages.length; k++) {
      const later = messages[k];
      if (!isObj(later) || later.role !== "user" || !Array.isArray(later.content)) break;
      if (later.content.some((blk) => isObj(blk) && blk.type === "tool_result")) {
        return errorResponse(`messages.${k}: tool_result blocks cannot be split across multiple user messages`);
      }
    }
  }
  return null;
}

function buildSseResponse(spec: MockTurnSpec, sig: string, turnIdx: number, defaultModel: string, defaultInputTokens: number): { response: Response; produced: ProducedTurn } {
  const chunks: unknown[] = [];
  const producedBlocks: Record<string, unknown>[] = [];
  const u = spec.usage ?? {};
  const hasToolUse = spec.blocks.some((b) => b.type === "tool_use");
  const stopReason = spec.stopReason ?? (hasToolUse ? "tool_use" : "end_turn");

  chunks.push({
    type: "message_start",
    message: {
      id: `msg_${turnIdx}`,
      type: "message",
      role: "assistant",
      content: [],
      model: spec.model ?? defaultModel,
      stop_reason: null,
      usage: {
        input_tokens: u.input_tokens ?? defaultInputTokens,
        cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
        cache_read_input_tokens: u.cache_read_input_tokens ?? 0,
        output_tokens: 1,
      },
    },
  });

  spec.blocks.forEach((b, index) => {
    if (b.type === "thinking") {
      chunks.push({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } });
      if (b.thinking !== "") {
        chunks.push({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: b.thinking } });
      }
      chunks.push({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: sig } });
      chunks.push({ type: "content_block_stop", index });
      producedBlocks.push({ type: "thinking", thinking: b.thinking, signature: sig });
    } else if (b.type === "redacted_thinking") {
      chunks.push({ type: "content_block_start", index, content_block: { type: "redacted_thinking", data: b.data } });
      chunks.push({ type: "content_block_stop", index });
      producedBlocks.push({ type: "redacted_thinking", data: b.data });
    } else if (b.type === "text") {
      chunks.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      if (b.text !== "") {
        chunks.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: b.text } });
      }
      chunks.push({ type: "content_block_stop", index });
      if (b.text !== "") producedBlocks.push({ type: "text", text: b.text });
    } else {
      chunks.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
      const raw = JSON.stringify(b.input);
      if (raw.length > 1) {
        const mid = Math.floor(raw.length / 2);
        chunks.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: raw.slice(0, mid) } });
        chunks.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: raw.slice(mid) } });
      } else {
        chunks.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: raw } });
      }
      chunks.push({ type: "content_block_stop", index });
      producedBlocks.push({ type: "tool_use", id: b.id, name: b.name, input: b.input });
    }
  });

  chunks.push({ type: "ping" });
  chunks.push({ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: u.output_tokens ?? 25 } });
  chunks.push({ type: "message_stop" });

  const all = new TextEncoder().encode(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join(""));
  const split = spec.split ?? 19;
  const parts: Uint8Array[] = [];
  for (let i = 0; i < all.length; i += split) parts.push(all.slice(i, i + split));
  const response = new Response(
    new ReadableStream({
      start(ctrl) {
        for (const p of parts) ctrl.enqueue(p);
        ctrl.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

  return {
    response,
    produced: {
      blocks: producedBlocks,
      thinkingBlocks: producedBlocks.filter(isThinking),
      nonThinkingBlocks: producedBlocks.filter((blk) => !isThinking(blk)),
    },
  };
}

export function createAnthropicMockServer(
  script: MockTurnSpec[] | ((body: Record<string, unknown>, reqIdx: number, info: { isSummary: boolean }) => MockTurnSpec),
): AnthropicMockServer {
  const requests: RecordedRequest[] = [];
  const acceptedBodies: Record<string, unknown>[] = [];
  const acceptedRawBodies: string[] = [];
  let producedTurns: ProducedTurn[] = [];
  const knownToolIds = new Set<string>();
  let sawSummaryRequest = false;
  let lastSummaryMarker: string | undefined;
  let scriptCursor = 0;

  const validateRequest = (body: Record<string, unknown>, isSummary: boolean): Response | null => {
    for (const key of FORBIDDEN_KEYS) {
      if (Object.hasOwn(body, key) && body[key] !== undefined) {
        return errorResponse(`${key}: extra inputs are not permitted`);
      }
    }
    if (!Array.isArray(body.messages)) return errorResponse("messages: must be an array");
    const messages = body.messages as unknown[];
    const pairingErr = validateToolPairing(messages);
    if (pairingErr) return pairingErr;

    if (sawSummaryRequest && !isSummary) {
      const marker = messages
        .filter((m): m is Record<string, unknown> => isObj(m) && m.role === "user")
        .flatMap(messageTexts)
        .find((t) => t.includes(SUMMARY_BASE_MARKER));
      if (marker && marker !== lastSummaryMarker) {
        producedTurns = [];
        lastSummaryMarker = marker;
        sawSummaryRequest = false;
      }
    }

    let cursor = 0;
    let sawThinking = false;
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i] as Record<string, unknown>;
      if (msg.role !== "assistant") continue;
      const content = msg.content as Record<string, unknown>[];
      const expectedSig = prefixSignature(body, messages.slice(0, i));
      for (let j = 0; j < content.length; j++) {
        const blk = content[j]!;
        if (blk.type === "thinking" && (typeof blk.signature !== "string" || blk.signature !== expectedSig)) {
          return sigMismatch(i, j);
        }
      }
      if (isSyntheticHfileTurn(content, knownToolIds)) {
        if (sawThinking) return sigMismatch(i, 0);
        continue;
      }
      if (cursor >= producedTurns.length) {
        return errorResponse(`messages.${i}: unexpected assistant turn not produced by server`);
      }
      const expected = producedTurns[cursor++]!;
      const actualThinking = content.filter(isThinking);
      const actualNonThinking = content.filter((b) => !isThinking(b));
      const isStrippedPlaceholder =
        expected.nonThinkingBlocks.length === 0 &&
        expected.thinkingBlocks.length > 0 &&
        actualThinking.length === 0 &&
        canonicalJson(actualNonThinking) === canonicalJson([{ type: "text", text: "[no visible reply]" }]);
      if (!isStrippedPlaceholder && canonicalJson(actualNonThinking) !== canonicalJson(expected.nonThinkingBlocks)) {
        return errorResponse(`messages.${i}: assistant turn does not match produced turn`);
      }
      if (expected.thinkingBlocks.length === 0) {
        if (actualThinking.length > 0) return sigMismatch(i, 0);
      } else if (actualThinking.length === 0) {
        if (sawThinking) return sigMismatch(i, 0);
      } else if (actualThinking.length !== expected.thinkingBlocks.length) {
        return sigMismatch(i, 0);
      } else {
        if (canonicalJson(content) !== canonicalJson(expected.blocks)) return sigMismatch(i, 0);
        sawThinking = true;
      }
    }

    if (cursor < producedTurns.length) {
      return errorResponse(`missing ${producedTurns.length - cursor} earlier assistant turn(s)`);
    }
    return null;
  };

  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const rawBody = String(init?.body ?? "");
    const body = JSON.parse(rawBody) as Record<string, unknown>;
    const msgs = Array.isArray(body.messages) ? (body.messages as unknown[]) : [];
    const last = msgs[msgs.length - 1];
    const isSummary = isObj(last) && last.role === "user" && messageTexts(last).some((t) => t.includes(SUMMARY_INSTRUCTION_MARKER));

    const rejection = validateRequest(body, isSummary);
    const reqIdx = requests.length;
    if (rejection) {
      requests.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string>, rawBody, body, status: rejection.status, isSummary });
      return rejection;
    }

    const spec =
      typeof script === "function"
        ? script(body, reqIdx, { isSummary })
        : script[Math.min(scriptCursor++, script.length - 1)]!;
    const sig = prefixSignature(body, msgs);
    const model = typeof body.model === "string" ? body.model : "claude-opus-5-5";
    const { response, produced } = buildSseResponse(spec, sig, reqIdx, model, Math.ceil(rawBody.length / 3));

    requests.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string>, rawBody, body, status: 200, isSummary });
    acceptedBodies.push(body);
    acceptedRawBodies.push(rawBody);
    if (isSummary) {
      sawSummaryRequest = true;
    } else {
      producedTurns.push(produced);
      for (const b of produced.nonThinkingBlocks) {
        if (b.type === "tool_use" && typeof b.id === "string") knownToolIds.add(b.id);
      }
    }
    return response;
  }) as typeof fetch;

  return {
    fetchImpl,
    requests,
    acceptedBodies,
    checkAllAppendOnly(from = 0, to = acceptedBodies.length) {
      for (let i = from; i < to - 1; i++) {
        const res = checkAppendOnly(acceptedBodies[i]!, acceptedBodies[i + 1]!);
        if (!res.ok) return res;
      }
      return { ok: true };
    },
    isMessagesBytePrefix(prevAcceptedIdx: number, nextAcceptedIdx: number) {
      const prevRaw = acceptedRawBodies[prevAcceptedIdx]!;
      const nextRaw = acceptedRawBodies[nextAcceptedIdx]!;
      const needle = '],"cache_control"';
      const cut = prevRaw.indexOf(needle);
      if (cut < 0) return false;
      return nextRaw.startsWith(prevRaw.slice(0, cut));
    },
  };
}
