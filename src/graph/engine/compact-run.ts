import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { entropySeed } from "../../core/clock.ts";
import { storeDbBlob } from "../../core/db-blobs.ts";
import { appendEvent, budgetWindowStatus, readRun, withEventTransaction } from "../../core/event-log.ts";
import { canonicalJson } from "../../core/jcs.ts";
import { sha256Hex } from "../../core/state-dir.ts";
import { ingestTranscriptItems, loadTranscriptItem, type TranscriptItem } from "../../core/transcript.ts";
import { compact, type CompactionResult, type CompactionStep } from "../../context/compaction.ts";
import { appendHistoryCards, chainHistory, historyCards, stripHistoryCards } from "../../context/fold/chain.ts";
import { appendFilesRead, CARRY_FILE_MAX_CHARS, filesReadBlock, stripFilesRead } from "../../context/fold/read-carry.ts";
import { appendReadRanges, outlineSymbolsFromIndex, readRangesBlock, stripReadRanges } from "../../context/fold/read-ranges.ts";
import { checkedGist } from "../../context/gist-check.ts";
import { autoPinDecisions } from "../../context/ledger/auto-pin.ts";
import type { GovernorConfig } from "../../context/governor.ts";
import { buildSourcePool } from "../../context/source-check.ts";
import { appendRecallPointer, stripRecallPointer } from "../../context/recall/pointer.ts";
import { applyFailedAttempts } from "../../context/trim/failed-attempts.ts";
import { applyStaleReads } from "../../context/trim/stale-reads.ts";
import { applyStashes } from "../../context/recall/stash.ts";
import {
  appendUnresolvedVerifierErrors,
  stripUnresolvedVerifierErrors,
  summarize,
  SummaryFailed,
  summaryItemText,
  type SummaryAttempt,
  type SummarySend,
} from "../../context/summary.ts";
import { summarizerPrefix } from "../../context/summary-flatten.ts";
import { assembleResponse, buildAssistantItem } from "../../providers/assemble.ts";
import { newSessionId } from "../../providers/profiles.ts";
import type { Provider } from "../../providers/types.ts";
import { activeVerifierErrors } from "../gate.ts";
import { checkReadPath } from "../../tools/read_file.ts";
import { markDistinctProgress, markStreamActivity } from "./guards.ts";
import { compileRunRequest, isFatalProviderError, isUnknownTurnCost, pinnedPrefix, pinnedSession, ProviderTurnError, responsePromptTokens } from "./provider-turn.ts";
import { rcRegistry, type RunContext } from "./run-context.ts";

export const COMPACTION_PROVISIONAL = { keepTurns: 3, minChars: 2_000, keepTail: 2, targetFraction: 0.5 } as const;

export const GIST_CHECK = { enabled: false };

export function compactionTarget(cfg: GovernorConfig): number {
  return Math.floor(COMPACTION_PROVISIONAL.targetFraction * Math.min(cfg.reminderTokens, cfg.soonTokens ?? Infinity));
}

// noTools comes only with a flattened transcript: Anthropic rejects tool_use history without tool definitions.
function summarizerPrefixRef(): { ref: string; bytes: string; stored: boolean } {
  const bytes = summarizerPrefix();
  return { ref: sha256Hex(Buffer.from(bytes, "utf8")), bytes, stored: false };
}

export function summarySender(rc: RunContext, provider: Provider, nodeId: string, signal: AbortSignal): SummarySend {
  return async (items, stage, opts) => {
    if (budgetWindowStatus(rc.db, rc.runId, { notifyOnly: rc.opts.notifyOnly }).shouldPause) {
      return { text: "", toolCalls: 0, error: "budget threshold reached", stop: true };
    }
    const prefix = opts?.noTools === true ? summarizerPrefixRef() : pinnedPrefix(rc);
    const strip = stage === "second_half" && provider.capabilities.passBack === "omit-as-run" ? items.length : undefined;
    const req = compileRunRequest(rc, provider, items, prefix, strip);
    const sessionHeader = rc.opts.profile?.sessionHeader;
    const sessionId = sessionHeader ? pinnedSession(rc) : undefined;
    if (sessionHeader && sessionId) req.headers = { ...req.headers, [sessionHeader]: sessionId };
    let resp;
    try {
      resp = await assembleResponse(provider.send(req, signal), { toolNames: req.toolNames, idPrefix: "summary", onDelta: () => markStreamActivity(rc) });
    } catch (e) {
      if (signal.aborted) throw e;
      return { text: "", toolCalls: 0, error: e instanceof Error ? e.message : String(e) };
    }
    if (resp.error) {
      if (isFatalProviderError(resp.error) || resp.error.kind === "aborted" || signal.aborted) {
        throw new ProviderTurnError(resp.error);
      }
      return { text: "", toolCalls: 0, error: resp.error.message };
    }
    const hop = resp.fallbacks[resp.fallbacks.length - 1];
    const promptTokens = responsePromptTokens(resp.usage, rc.opts.profile, hop);
    const sentBody = hop?.model !== undefined ? { ...req.body, model: hop.model } : req.body;
    const requestHash = sha256Hex(canonicalJson(sentBody));
    const model = (sentBody.model as string | undefined) ?? undefined;
    const providerId = hop?.to ?? provider.id;
    const estimatedCostUsd = resp.usage?.priceUsd !== undefined ? resp.usage.priceUsd : resp.usage?.providerCostUsd;
    const unknownCost = isUnknownTurnCost(estimatedCostUsd, rc.opts.profile?.id);
    const assistant: TranscriptItem = buildAssistantItem(resp);
    withEventTransaction(rc.db, () => {
      if (!prefix.stored) storeDbBlob(rc.db, prefix.bytes);
      for (const f of resp.fallbacks) appendEvent(rc.db, rc.runId, "provider.fallback", { nodeId, ...f }, { actor: "kernel" });
      for (const cause of resp.degraded) appendEvent(rc.db, rc.runId, "provider.degraded", { nodeId, provider: provider.id, cause }, { actor: "kernel" });
      appendEvent(
        rc.db,
        rc.runId,
        "model.request",
        {
          nodeId,
          provider: providerId,
          ...(model ? { model } : {}),
          requestHash,
          ...(sessionId ? { sessionId } : {}),
          ...(provider.capabilities.passBack === "omit-as-run" ? { passBack: provider.capabilities.passBack } : {}),
          prefixRef: prefix.ref,
          purpose: opts?.purpose ?? "summary",
        },
        { actor: "kernel" },
      );
      const stored = ingestTranscriptItems(rc.db, [{ source: "model", item: assistant }]);
      appendEvent(
        rc.db,
        rc.runId,
        "model.response",
        {
          nodeId,
          blobRef: stored.meta[0]!.blobRef,
          finishReason: resp.finishReason,
          parsedVia: resp.parsedVia,
          ...(resp.usage ? { usage: resp.usage } : {}),
          ...(promptTokens !== undefined ? { promptTokens } : {}),
          ...(unknownCost ? { usageEstimated: true } : {}),
          purpose: opts?.purpose ?? "summary",
        },
        {
          actor: "kernel",
          ...(resp.usage ? { tokensIn: resp.usage.inputTokens, tokensOut: resp.usage.outputTokens } : {}),
          costUsd: unknownCost ? null : (estimatedCostUsd ?? 0),
        },
      );
    });
    prefix.stored = true;
    markDistinctProgress(rc);
    const stop = budgetWindowStatus(rc.db, rc.runId, { notifyOnly: rc.opts.notifyOnly }).shouldPause;
    return { text: resp.text, toolCalls: resp.toolCalls.length + resp.brokenCalls.length, ...(stop ? { stop: true } : {}) };
  };
}

export type CompactionRun =
  | { ok: true; result: CompactionResult; sessionId?: string }
  | { ok: false; reason: "summary_failed"; attempts: SummaryAttempt[] };

function readCarried(rc: RunContext, path: string, maxChars?: number): string | null {
  const r = checkReadPath({ path }, rc.opts.projectRoot, { stateDir: rc.opts.stateDir, harnessRoot: rc.opts.harnessRoot, suggest: false });
  if ("reason" in r) return null;
  try {
    if (maxChars === undefined) return readFileSync(r.abs, "utf8");
    return readPrefixChars(r.abs, maxChars);
  } catch {
    return null;
  }
}

function statCarried(rc: RunContext, path: string): number | null {
  const r = checkReadPath({ path }, rc.opts.projectRoot, { stateDir: rc.opts.stateDir, harnessRoot: rc.opts.harnessRoot, suggest: false });
  if ("reason" in r) return null;
  try {
    return statSync(r.abs).size;
  } catch {
    return null;
  }
}

function readPrefixChars(abs: string, maxChars: number): string {
  const fd = openSync(abs, "r");
  try {
    const decoder = new TextDecoder();
    const buf = Buffer.alloc(65536);
    let out = "";
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) return out;
      out += decoder.decode(buf.subarray(0, n), { stream: true });
      if (out.length > maxChars) return out.slice(0, maxChars + 1);
    }
  } finally {
    closeSync(fd);
  }
}

export async function runCompaction(
  rc: RunContext,
  provider: Provider,
  nodeId: string,
  level: 1 | 2 | 3,
  cfg: GovernorConfig,
  signal: AbortSignal,
  initialTokens?: number,
): Promise<CompactionRun> {
  const sender = summarySender(rc, provider, nodeId, signal);
  let result: CompactionResult;
  let committed: { steps: CompactionStep[]; tokens: number } | undefined;
  const logCompacted = (steps: readonly CompactionStep[], tokens: number): string | undefined => {
    let rotated: string | undefined;
    if (steps.some((s) => s.strategy === "summarize") && rc.opts.profile?.sessionHeader) {
      rotated = newSessionId(rc.opts.random ?? (() => entropySeed() / 2 ** 32));
      rc.sessionId = rotated;
    }
    appendEvent(
      rc.db,
      rc.runId,
      "governor.compacted",
      { nodeId, level, steps, tokens, underTarget: tokens <= compactionTarget(cfg), ...(rotated ? { sessionId: rotated } : {}) },
      { actor: "kernel" },
    );
    return rotated;
  };
  try {
    // Masking edits earlier tool results and a kept tail replays old thinking: both void Anthropic signatures.
    const appendOnly = provider.capabilities.passBack === "omit-as-run";
    result = await compact(rc.db, rc.runId, {
      prefixBytes: pinnedPrefix(rc).bytes,
      target: compactionTarget(cfg),
      ...(initialTokens !== undefined ? { initialTokens } : {}),
      ...(cfg.nowTokens !== undefined ? { maxTokens: cfg.nowTokens } : {}),
      mask: { keepTurns: COMPACTION_PROVISIONAL.keepTurns, minChars: COMPACTION_PROVISIONAL.minChars },
      keepTail: appendOnly ? 0 : COMPACTION_PROVISIONAL.keepTail,
      ...(appendOnly ? { strategies: ["summarize"] } : {}),
      ...(!appendOnly && rcRegistry(rc).tools.has("context_fold") ? { stash: () => applyStashes(rc.db, rc.runId).seq } : {}),
      ...(!appendOnly && rc.opts.codeGraph?.staleReads === true
        ? { staleReads: () => applyStaleReads(rc.db, rc.runId, { expandTool: rcRegistry(rc).tools.has("history_expand") }) }
        : {}),
      ...(!appendOnly && rc.opts.codeGraph?.cleanFailures === true
        ? { cleanFailures: () => applyFailedAttempts(rc.db, rc.runId, { expandTool: rcRegistry(rc).tools.has("history_expand") }) }
        : {}),
      label: (text, seqFrom, seqTo) => {
        const labelled = appendUnresolvedVerifierErrors(summaryItemText(text, seqFrom, seqTo), activeVerifierErrors(readRun(rc.db, rc.runId)));
        const tools = rcRegistry(rc).tools;
        let carded = tools.has("history_find") ? appendHistoryCards(labelled, historyCards(chainHistory(rc.db, rc.runId))) : labelled;
        if (rc.opts.codeGraph?.carryReads === true) {
          carded = appendFilesRead(carded, filesReadBlock(
            chainHistory(rc.db, rc.runId).entries,
            (p) => readCarried(rc, p, CARRY_FILE_MAX_CHARS + 1),
            (p) => statCarried(rc, p),
          ));
        }
        if (rc.opts.codeGraph?.foldRanges === true) {
          carded = appendReadRanges(carded, readRangesBlock(
            chainHistory(rc.db, rc.runId).entries,
            (p) => outlineSymbolsFromIndex(rc.opts.projectRoot, rc.opts.stateDir, p),
          ));
        }
        return tools.has("context_list") ? appendRecallPointer(carded) : carded;
      },
      summarize: async (items, previous, span) => {
        const strip = (t: string) => stripUnresolvedVerifierErrors(stripHistoryCards(stripFilesRead(stripReadRanges(stripRecallPointer(t)))));
        const cleaned = items.map((i) => (i.kind === "summary" ? { ...i, text: strip(i.text) } : i));
        const prev = previous === undefined ? undefined : strip(previous);
        const write = async (part: readonly TranscriptItem[], p?: string) => (await summarize(sender, part, p)).text;
        if (!(rc.opts.gistCheck === true || GIST_CHECK.enabled) || span === undefined) return write(cleaned, prev);
        const { text, record } = await checkedGist({
          items: cleaned,
          ...(prev !== undefined ? { previous: prev } : {}),
          span,
          pool: buildSourcePool(chainHistory(rc.db, rc.runId).events, cleaned),
          resolve: (ref) => {
            try {
              return loadTranscriptItem(rc.db, ref);
            } catch {
              return null;
            }
          },
          write,
        });
        return { text, gist: record };
      },
      onStep: (steps, tokens) => { committed = { steps: [...steps], tokens }; },
    });
  } catch (e) {
    if (committed && committed.steps.length > 0) logCompacted(committed.steps, committed.tokens);
    if (e instanceof SummaryFailed) {
      appendEvent(rc.db, rc.runId, "governor.compaction_failed", { nodeId, level, attempts: e.attempts }, { actor: "kernel" });
      return { ok: false, reason: "summary_failed", attempts: e.attempts };
    }
    throw e;
  } finally {
    // A mask rewrite may have landed before a failed or thrown summary.
    rc.transcript = null;
    rc.stripThinkingBefore = null;
    rc.seenReads.clear();
    rc.usageMark = null;
  }
  const rotated = result.steps.length > 0 ? logCompacted(result.steps, result.tokens) : undefined;
  if (rc.opts.codeGraph?.autoPin === true && result.steps.some((s) => s.strategy === "summarize")) {
    await autoPinDecisions(rc.db, rc.runId, async (prompt) => {
      const reply = await sender([{ kind: "user_text", text: prompt }], undefined, { noTools: true, purpose: "auto_pin" });
      return reply.error !== undefined || reply.stop === true ? null : reply.text;
    });
  }
  return rotated ? { ok: true, result, sessionId: rotated } : { ok: true, result };
}
