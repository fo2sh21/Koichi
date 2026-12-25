import { entropySeed } from "../../core/clock.ts";
import { readDbBlob, storeDbBlob } from "../../core/db-blobs.ts";
import { appendEvent, withEventTransaction, type AppendOptions } from "../../core/event-log.ts";
import { canonicalJsonCached } from "../../core/jcs.ts";
import { projectedTranscript, type TranscriptRow } from "../../core/projections.ts";
import { sha256Hex } from "../../core/state-dir.ts";
import {
  collectToolCallIds,
  encodeTranscriptItem,
  ingestTranscriptItems,
  loadTranscriptItem,
  rewriteTranscript,
  scrubTranscriptItem,
  type TranscriptEntry,
  type TranscriptItem,
} from "../../core/transcript.ts";
import { MAX_IMAGE_BYTES } from "../../context/attachments.ts";
import { chainHops } from "../../context/fold/hops.ts";
import { compile, compilePrefix } from "../../context/compiler.ts";
import { instructionFileEntries, readInstructionFiles } from "../../context/instruction-files.ts";
import { repoMapEntries } from "./repo-map-entries.ts";
import { ledgerEntries } from "./ledger-entries.ts";
import { firstInstructionCall, hasHumanMessage, planFileRules, recordInstructionHashes, recordUserRules } from "./ledger-hooks.ts";
import { logRelevance, takeRelevance } from "./ledger-relevance.ts";
import { assembleResponse, buildAssistantItem } from "../../providers/assemble.ts";
import { newSessionId, type DialectProfile } from "../../providers/profiles.ts";
import type { BrokenToolCall, CompiledRequest, FallbackHop, Provider, ProviderErrorKind, StreamEvent, Usage } from "../../providers/types.ts";
import { fewerStops } from "./fewer-stops.ts";
import type { TaskContract } from "../../context/prefix-sections.ts";
import { renderTail } from "./tail.ts";
import type { GraphManifestSpec, ModelToolProposal } from "../nodes.ts";
import type { ModelDelta } from "./types.ts";
import { StreamScrubber } from "../../core/scrub.ts";

function scrubbedDeltaSink(nodeId: string, onDelta: (delta: ModelDelta) => void): (event: StreamEvent) => void {
  const textScrub = new StreamScrubber();
  const reasoningScrub = new StreamScrubber();
  const emit = (stream: "text" | "reasoning", chunk: string): void => {
    if (chunk.length === 0) return;
    try {
      onDelta({ nodeId, stream, chunk });
    } catch {
      return;
    }
  };
  return (event: StreamEvent): void => {
    if (event.type === "text") {
      emit("text", textScrub.push(event.delta));
    } else if (event.type === "reasoning") {
      emit("reasoning", reasoningScrub.push(event.delta));
    } else if (event.type === "finish") {
      emit("text", textScrub.flush());
      emit("reasoning", reasoningScrub.flush());
    }
  };
}
import { noteBillingSource, noteRateLimitedTurn } from "./quota-check.ts";
import { rcRegistry, type RunContext } from "./run-context.ts";
import { markStreamActivity } from "./guards.ts";
import { hasDeliveredUserText, promptPartsFor } from "./prompt-parts.ts";

export interface KernelTurn {
  proposals: ModelToolProposal[];
  brokenCalls: BrokenToolCall[];
  text: string;
  finalAnswer?: string;
  stopReason: "completed" | "continue";
  tokensIn?: number;
  tokensOut?: number;
  estimatedCostUsd?: number | null;
  emitSubgraph?: GraphManifestSpec;
}

export interface SentTurn {
  turn: KernelTurn;
  /** Logs the request, response, summary and transcript in one transaction; nothing is logged for a turn that threw. */
  record: (modelTurnPayload: Record<string, unknown>, modelTurnOpts: AppendOptions) => void;
}

const TRUNCATED_REASONING_NOTE =
  "Your previous reply hit the output token limit while reasoning and produced no text or tool call; you must answer directly or make one tool call.";

function cutCallNote(name: string | undefined): string {
  return `Your previous reply hit the output token limit in the middle of ${name === undefined ? "a tool call" : `a call to ${name}`}. That call was cut off and did not run; make it again, with smaller arguments if they were long.`;
}

export const FATAL: ReadonlySet<ProviderErrorKind> = new Set(["missing_key", "auth", "spend_limit", "bad_request", "unsupported"]);

/** A long Retry-After means the quota window is spent; waiting it out inside a turn only trips the watchdog. */
export function isFatalProviderError(error: Extract<StreamEvent, { type: "error" }>): boolean {
  return FATAL.has(error.kind) || error.retryAfterMs !== undefined;
}

export class ProviderTurnError extends Error {
  readonly error: Extract<StreamEvent, { type: "error" }>;
  readonly fatal: boolean;
  constructor(error: Extract<StreamEvent, { type: "error" }>) {
    super(error.message);
    this.name = "ProviderTurnError";
    this.error = error;
    this.fatal = isFatalProviderError(error);
  }
}

export function isUnknownTurnCost(cost: number | null | undefined, profileId?: string): boolean {
  if (cost === null) return true;
  if (cost === undefined) return profileId !== "local";
  return false;
}

export function responsePromptTokens(
  usage: Usage | undefined,
  profile: Pick<DialectProfile, "cachedInsideInput"> | undefined,
  hop: FallbackHop | undefined,
): number | undefined {
  if (hop !== undefined || usage === undefined) return undefined;
  if (typeof usage.cacheReadTokens !== "number" || !Number.isFinite(usage.cacheReadTokens)) return undefined;
  if (typeof usage.inputTokens !== "number" || !Number.isFinite(usage.inputTokens)) return undefined;
  return profile?.cachedInsideInput ? usage.inputTokens : usage.inputTokens + usage.cacheReadTokens;
}

function computeStripThinkingBefore(db: RunContext["db"], runId: string, liveRows: readonly TranscriptRow[]): number {
  const rewrites = db
    .query("SELECT seq, payload FROM events WHERE run_id = ? AND kind = 'transcript.rewrite' AND actor = 'kernel' ORDER BY seq DESC")
    .all(runId) as { seq: number; payload: string }[];
  for (const r of rewrites) {
    let kind: unknown;
    try {
      kind = (JSON.parse(r.payload) as { kind?: unknown }).kind;
    } catch {
      continue;
    }
    if (typeof kind === "string") {
      let count = 0;
      for (let i = 0; i < liveRows.length; i++) {
        const row = liveRows[i]!;
        if (row.item_kind === "assistant" && row.seq <= r.seq) count = i + 1;
      }
      return count;
    }
  }
  return 0;
}

export function runTranscript(rc: RunContext): TranscriptItem[] {
  if (!rc.transcript || rc.stripThinkingBefore === null) {
    const rows = projectedTranscript(rc.db, rc.runId).filter((r) => r.superseded_by === null);
    if (!rc.transcript) rc.transcript = rows.map((r) => loadTranscriptItem(rc.db, r.blob_ref));
    if (rc.stripThinkingBefore === null) rc.stripThinkingBefore = computeStripThinkingBefore(rc.db, rc.runId, rows);
  }
  return rc.transcript;
}

export function prefixContract(rc: RunContext): TaskContract {
  const g = rc.desugared;
  return {
    tier: g.tier,
    allowedTools: g.planEnvelope.allowedTools,
    maxEffectClass: g.planEnvelope.maxEffectClass,
    allowOutsideRoot: g.planEnvelope.allowOutsideRoot === true,
    ...(g.caps.maxLoopIterations !== undefined ? { maxLoopIterations: g.caps.maxLoopIterations } : {}),
    maxToolsPerTurn: g.caps.maxToolsPerTurn,
    ...(rc.opts.maxSteps !== undefined ? { maxSteps: rc.opts.maxSteps } : {}),
    ...(rc.opts.maxTokens !== undefined ? { maxTokens: rc.opts.maxTokens } : {}),
    ...(rc.opts.maxCostUsd !== undefined ? { maxCostUsd: rc.opts.maxCostUsd } : {}),
    ...(fewerStops(rc) ? { fewerStops: true as const } : {}),
  };
}

export function pinnedPrefix(rc: RunContext): NonNullable<RunContext["prefix"]> {
  if (rc.prefix) return rc.prefix;
  const row = rc.db
    .query("SELECT payload FROM events WHERE run_id = ? AND kind = 'model.request' ORDER BY id LIMIT 1")
    .get(rc.runId) as { payload: string } | null;
  const ref = rc.persisted.prefixRef ?? (row ? (JSON.parse(row.payload) as { prefixRef?: string }).prefixRef : undefined);
  if (ref) {
    rc.prefix = { ref, bytes: readDbBlob(rc.db, ref).toString("utf8"), stored: true };
  } else {
    const bytes = compilePrefix(rcRegistry(rc), {
      contract: { ...prefixContract(rc), ...(rc.activeToolsets.length > 0 ? { activeToolsets: [...rc.activeToolsets] } : {}) },
      ...(rc.opts.operatorInstructions ? { operatorInstructions: rc.opts.operatorInstructions } : {}),
      nodeProfile: rc.desugared.profile,
    });
    rc.prefix = { ref: sha256Hex(Buffer.from(bytes, "utf8")), bytes, stored: false };
  }
  return rc.prefix;
}

export function pinnedSession(rc: RunContext): string {
  if (rc.sessionId) return rc.sessionId;
  const rows = rc.db
    .query("SELECT kind, payload FROM events WHERE run_id = ? AND kind IN ('governor.compacted', 'model.request') ORDER BY seq DESC")
    .all(rc.runId) as { kind: string; payload: string }[];
  let fallback: string | undefined;
  for (const row of rows) {
    let payload: { sessionId?: unknown; purpose?: unknown };
    try {
      payload = JSON.parse(row.payload) as { sessionId?: unknown; purpose?: unknown };
    } catch {
      continue;
    }
    if (typeof payload.sessionId !== "string" || payload.sessionId === "") continue;
    if (row.kind === "model.request" && typeof payload.purpose === "string" && payload.purpose !== "") {
      fallback ??= payload.sessionId;
      continue;
    }
    rc.sessionId = payload.sessionId;
    return rc.sessionId;
  }
  if (fallback !== undefined) {
    rc.sessionId = fallback;
    return rc.sessionId;
  }
  const persisted = rc.persisted.sessionId ?? null;
  rc.sessionId = persisted ?? newSessionId(rc.opts.random ?? (() => entropySeed() / 2 ** 32));
  return rc.sessionId;
}

export function compileRunRequest(
  rc: RunContext,
  provider: Provider,
  items: readonly TranscriptItem[],
  prefix = pinnedPrefix(rc),
  stripThinkingBefore?: number,
  tail?: string,
): CompiledRequest {
  const attachments = new Map<string, Buffer>();
  for (const item of items) {
    if (item.kind === "attachment" && !attachments.has(item.blobRef)) {
      attachments.set(item.blobRef, readDbBlob(rc.db, item.blobRef));
    }
  }
  let strip: number;
  if (stripThinkingBefore !== undefined) {
    strip = stripThinkingBefore;
  } else {
    if (rc.stripThinkingBefore === null) runTranscript(rc);
    strip = rc.stripThinkingBefore ?? 0;
  }
  return compile(prefix.bytes, items, {
    passBack: provider.capabilities.passBack,
    profile: rc.opts.profile,
    model: rc.opts.model,
    attachments,
    imageInput: rc.opts.profile?.imageInput,
    ...(strip > 0 ? { stripThinkingBefore: strip } : {}),
    ...(tail !== undefined && tail !== "" ? { tail } : {}),
  });
}

function attachmentEntries(rc: RunContext, transcript: readonly TranscriptItem[]): TranscriptEntry[] {
  const list = rc.opts.attachments;
  if (!list || list.length === 0) return [];
  const delivered = new Set(
    (
      rc.db
        .query("SELECT blob_ref AS blobRef FROM proj_transcript WHERE run_id = ? AND item_kind = 'attachment'")
        .all(rc.runId) as { blobRef: string }[]
    ).map((r) => r.blobRef),
  );
  const entries: TranscriptEntry[] = [];
  for (const { part, content } of list) {
    const blobRef =
      part.media === "image"
        ? storeDbBlob(rc.db, content, { allowBinary: true, maxBytes: MAX_IMAGE_BYTES })
        : storeDbBlob(rc.db, content);
    const item: TranscriptItem = {
      kind: "attachment",
      name: part.name,
      media: part.media,
      mime: part.mime,
      bytes: part.bytes,
      blobRef,
    };
    const scrubbed = scrubTranscriptItem(item).item;
    if (scrubbed.kind !== "attachment") continue;
    const rowRef = sha256Hex(Buffer.from(encodeTranscriptItem(scrubbed), "utf8"));
    if (delivered.has(rowRef)) continue;
    entries.push({ source: "user", item: scrubbed });
    delivered.add(rowRef);
  }
  return entries;
}

function newInputs(rc: RunContext, transcript: readonly TranscriptItem[], prompt: string | undefined): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  const text = prompt && prompt.trim() !== "" ? prompt : transcript.length === 0 ? `Task: ${rc.persisted.manifest.id}` : undefined;
  if (text !== undefined) {
    const scrubbed = scrubTranscriptItem({ kind: "user_text", text }).item;
    if (scrubbed.kind === "user_text" && !hasDeliveredUserText(rc.db, rc.runId, scrubbed, transcript)) {
      entries.push({ source: "user", item: scrubbed });
    }
  }
  entries.push(...attachmentEntries(rc, transcript));
  return entries;
}

function loggedToolCallIds(db: RunContext["db"], runId: string): Set<string> {
  const ids = new Set<string>();
  for (const hop of chainHops(db, runId)) {
    const rows = db
      .query(
        "SELECT payload FROM events WHERE run_id = ? AND seq < ? AND actor = 'kernel' AND kind IN ('transcript.append', 'transcript.rewrite', 'transcript.seeded') AND payload LIKE '%toolCallId%'",
      )
      .all(hop.runId, hop.until) as { payload: string }[];
    for (const r of rows) {
      let items: unknown;
      try {
        items = (JSON.parse(r.payload) as { items?: unknown }).items;
      } catch {
        continue;
      }
      if (!Array.isArray(items)) continue;
      for (const raw of items) {
        const m = raw as { toolCallId?: unknown; toolCallIds?: unknown };
        if (typeof m.toolCallId === "string") ids.add(m.toolCallId);
        if (Array.isArray(m.toolCallIds)) {
          for (const id of m.toolCallIds) if (typeof id === "string") ids.add(id);
        }
      }
    }
  }
  return ids;
}

export async function sendModelTurn(rc: RunContext, provider: Provider, nodeId: string, prompt: string | undefined, signal: AbortSignal): Promise<SentTurn> {
  const { db, runId, opts } = rc;
  const transcript = runTranscript(rc);
  const inputs = newInputs(rc, transcript, prompt);
  let hfileEntries: TranscriptEntry[] = [];
  let needsInstructionRewrite = false;
  const seen = [...transcript, ...inputs.map((e) => e.item)];
  const filesOn = opts.profile?.instructionFiles !== "off";
  const rawPrompt = prompt && prompt.trim() !== "" ? prompt : transcript.length === 0 ? `Task: ${rc.persisted.manifest.id}` : "";
  const turnParts = promptPartsFor(rawPrompt, rc.opts.promptParts);
  const hasUserMessage = hasHumanMessage(inputs, turnParts ?? rc.opts.promptParts);
  const files = filesOn ? readInstructionFiles(opts.projectRoot, { stateDir: opts.stateDir, harnessRoot: opts.harnessRoot }) : [];
  const filePlan = filesOn ? planFileRules(rc, files, { add: hasUserMessage || firstInstructionCall(rc, transcript), retire: hasUserMessage }) : null;
  const mapEntries = await repoMapEntries(opts, seen);
  if (!filesOn) inputs.push(...mapEntries);
  else {
    hfileEntries = [...instructionFileEntries(seen, files), ...mapEntries];
    const hasThinking = transcript
      .slice(rc.stripThinkingBefore ?? 0)
      .some((i) => i.kind === "assistant" && i.reasoning.some((r) => !r.dropped && (r.field === "thinking" || r.field === "redacted_thinking")));
    if (hfileEntries.length > 0 && provider.capabilities.passBack === "omit-as-run" && hasThinking) {
      needsInstructionRewrite = true;
    } else {
      inputs.push(...hfileEntries);
    }
  }
  const notes = rc.pendingNotes.length > 0 ? [...rc.pendingNotes] : [];
  const scratchNote = opts.scratchDir ? `Scratch folder: ${opts.scratchDir} — put throwaway files here, never in the project.` : undefined;
  // The stored transcript is home-redacted on ingest, so send and match the scrubbed form.
  const scrubbedScratch = scratchNote ? scrubTranscriptItem({ kind: "note", text: scratchNote }).item : undefined;
  const scratchTexts = new Set([scratchNote, scrubbedScratch?.kind === "note" ? scrubbedScratch.text : undefined].filter((t): t is string => t !== undefined));
  const hasScratchNote =
    scrubbedScratch !== undefined &&
    (transcript.some((i) => i.kind === "note" && scratchTexts.has(i.text)) ||
      notes.some((e) => e.item.kind === "note" && scratchTexts.has(e.item.text)));
  if (scrubbedScratch && !hasScratchNote) {
    notes.push({ source: "harness", item: scrubbedScratch });
  }
  notes.push(...ledgerEntries(rc, seen, filePlan?.preview));
  const relevance = takeRelevance(rc, inputs, filePlan?.preview);
  notes.push(...relevance.notes);
  if (!needsInstructionRewrite && notes.length > 0) inputs.push(...notes);
  const items = [
    ...transcript,
    ...inputs.map((e) => e.item),
    ...(needsInstructionRewrite ? [...hfileEntries, ...notes].map((e) => e.item) : []),
  ];
  const prefix = pinnedPrefix(rc);
  const stripBefore = needsInstructionRewrite ? transcript.length + inputs.length + 1 : undefined;
  const req = compileRunRequest(rc, provider, items, prefix, stripBefore, renderTail(rc));
  const sessionHeader = opts.profile?.sessionHeader;
  const sessionId = sessionHeader ? pinnedSession(rc) : undefined;
  if (sessionHeader && sessionId) req.headers = { ...req.headers, [sessionHeader]: sessionId };
  // Ids must differ per turn across the run chain: reusing a generated id after a fold aliases a new result to an old handle.
  const usedIds = collectToolCallIds(items);
  for (const id of loggedToolCallIds(db, runId)) usedIds.add(id);
  let callTurn = items.filter((i) => i.kind === "assistant").length;
  while ([...usedIds].some((id) => id.startsWith(`call${callTurn}_`))) callTurn++;
  const idPrefix = `call${callTurn}`;
  const sink = rc.opts.onDelta ? scrubbedDeltaSink(nodeId, rc.opts.onDelta) : undefined;
  const resp = await assembleResponse(provider.send(req, signal), {
    toolNames: req.toolNames, idPrefix, usedIds,
    onDelta: (e) => {
      markStreamActivity(rc);
      sink?.(e);
    },
  });
  if (resp.error) {
    if (resp.error.kind === "rate_limited") noteRateLimitedTurn(rc);
    throw new ProviderTurnError(resp.error);
  }
  const hop = resp.fallbacks[resp.fallbacks.length - 1];
  const promptTokens = responsePromptTokens(resp.usage, opts.profile, hop);
  const sentBody = hop?.model !== undefined ? { ...req.body, model: hop.model } : req.body;
  const requestHash = sha256Hex(canonicalJsonCached(sentBody, rc.jcsCache));

  const proposals: ModelToolProposal[] = resp.toolCalls.map((c) => ({ tool: c.name, args: c.args, toolCallId: c.id }));
  const control = resp.stubControl;
  const derived = proposals.length > 0 || resp.brokenCalls.length > 0 || resp.truncated || resp.finishReason !== "stop" ? "continue" : "completed";
  const stopReason = control?.stopReason ?? derived;
  const estimatedCostUsd = resp.usage?.priceUsd !== undefined ? resp.usage.priceUsd : resp.usage?.providerCostUsd;
  const turn: KernelTurn = {
    proposals,
    brokenCalls: resp.brokenCalls,
    text: resp.text,
    stopReason,
    ...(stopReason === "completed" && resp.text !== "" ? { finalAnswer: resp.text } : {}),
    ...(resp.usage ? { tokensIn: resp.usage.inputTokens, tokensOut: resp.usage.outputTokens } : {}),
    ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
    ...(control?.emitSubgraph ? { emitSubgraph: control.emitSubgraph } : {}),
  };
  const truncatedReasoningOnly =
    provider.capabilities.wire !== "anthropic" && resp.truncated && resp.text === "" && proposals.length === 0 && resp.brokenCalls.length === 0;
  const assistant: TranscriptItem = truncatedReasoningOnly
    ? { kind: "assistant", text: "", reasoning: [], toolCalls: [] }
    : buildAssistantItem(resp);
  const model = (sentBody.model as string | undefined) ?? undefined;

  const record = (modelTurnPayload: Record<string, unknown>, modelTurnOpts: AppendOptions): void => {
    const appended: TranscriptItem[] = [];
    let didScrubRewrite = false;
    withEventTransaction(db, () => {
      filePlan?.commit();
      if (!prefix.stored) storeDbBlob(db, prefix.bytes);
      if (inputs.length > 0) {
        const inStored = ingestTranscriptItems(db, inputs, turnParts);
        const inEvent = appendEvent(db, runId, "transcript.append", { items: inStored.meta }, { actor: "kernel" });
        recordUserRules(rc, inEvent.seq, inputs, inStored.items, turnParts);
        appended.push(...inStored.items);
      }
      if (needsInstructionRewrite) {
        const rw = rewriteTranscript(db, runId, {
          kind: "instruction_update",
          reason: "instruction files updated",
          supersedes: [],
          entries: hfileEntries,
        });
        appended.push(...rw.stored.items);
        if (notes.length > 0) {
          const noteStored = ingestTranscriptItems(db, notes);
          appendEvent(db, runId, "transcript.append", { items: noteStored.meta }, { actor: "kernel" });
          appended.push(...noteStored.items);
        }
      }
      if (filesOn) recordInstructionHashes(rc, files);
      logRelevance(rc, relevance.hits);
      for (const f of resp.fallbacks) appendEvent(db, runId, "provider.fallback", { nodeId, ...f }, { actor: "kernel" });
      for (const cause of resp.degraded) appendEvent(db, runId, "provider.degraded", { nodeId, provider: provider.id, cause }, { actor: "kernel" });
      appendEvent(
        db,
        runId,
        "model.request",
        { nodeId, provider: hop?.to ?? provider.id, ...(model ? { model } : {}), requestHash, ...(sessionId ? { sessionId } : {}), ...(provider.capabilities.passBack === "omit-as-run" ? { passBack: provider.capabilities.passBack } : {}), prefixRef: prefix.ref },
        { actor: "kernel" },
      );
      const outStored = ingestTranscriptItems(db, [{ source: "model", item: assistant }]);
      appendEvent(
        db,
        runId,
        "model.response",
        {
          nodeId,
          blobRef: outStored.meta[0]!.blobRef,
          finishReason: resp.finishReason,
          parsedVia: resp.parsedVia,
          ...(resp.usage ? { usage: resp.usage } : {}),
          ...(promptTokens !== undefined ? { promptTokens } : {}), ...(truncatedReasoningOnly ? { baselineOutputTokens: 0 } : {}),
        },
        { actor: "kernel" },
      );
      appendEvent(db, runId, "model.turn", modelTurnPayload, modelTurnOpts);
      appendEvent(db, runId, "transcript.append", { items: outStored.meta }, { actor: "kernel" });
      appended.push(...outStored.items);
      if (outStored.reasoningDropped && provider.capabilities.passBack === "omit-as-run") {
        didScrubRewrite = true;
        appendEvent(
          db,
          runId,
          "transcript.rewrite",
          { kind: "scrub_removal", reason: "dropped reasoning block containing a secret", supersedes: [], items: [] },
          { actor: "kernel" },
        );
      }
    });
    prefix.stored = true;
    transcript.push(...appended);
    if (needsInstructionRewrite || didScrubRewrite) rc.stripThinkingBefore = null;
    if (didScrubRewrite) rc.usageMark = null;
    if (resp.usage) {
      if (!didScrubRewrite) {
        // Cut-off reasoning was not appended to transcript, so exclude its outputTokens from the baseline.
        rc.usageMark = {
          usage: { inputTokens: promptTokens ?? resp.usage.inputTokens, outputTokens: truncatedReasoningOnly ? 0 : resp.usage.outputTokens },
          atLength: transcript.length,
        };
      }
      noteBillingSource(rc, resp.usage.billingSource);
    }
    const lengthNote = resp.cutCall ? cutCallNote(resp.cutCall.name) : truncatedReasoningOnly ? TRUNCATED_REASONING_NOTE : undefined;
    rc.pendingNotes = lengthNote === undefined ? [] : [{ source: "harness", item: { kind: "note", text: lengthNote } }];
  };
  return { turn, record };
}

/** Call inside the transaction that logs the tool.result, so the result and its transcript item commit together. */
export { appendToolResult } from "./tool-result.ts";

export function noteAppended(rc: RunContext, items: readonly TranscriptItem[]): void {
  if (rc.transcript) rc.transcript.push(...items);
}

export function applyRewrite(rc: RunContext, r: Parameters<typeof rewriteTranscript>[2]): void {
  rewriteTranscript(rc.db, rc.runId, r);
  rc.transcript = null;
  rc.stripThinkingBefore = null;
  rc.seenReads.clear();
  rc.usageMark = null;
}
