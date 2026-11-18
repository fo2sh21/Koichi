import { entropySeed } from "../../core/clock.ts";
import { storeDbBlob } from "../../core/db-blobs.ts";
import { appendEvent, withEventTransaction } from "../../core/event-log.ts";
import { canonicalJson } from "../../core/jcs.ts";
import { sha256Hex } from "../../core/state-dir.ts";
import { ingestTranscriptItems, type TranscriptItem } from "../../core/transcript.ts";
import { compile } from "../../context/compiler.ts";
import { compact, type CompactionResult } from "../../context/compaction.ts";
import type { GovernorConfig } from "../../context/governor.ts";
import { summarize, SummaryFailed, summaryItemText, type SummaryAttempt, type SummarySend } from "../../context/summary.ts";
import { assembleResponse } from "../../providers/assemble.ts";
import { newSessionId } from "../../providers/profiles.ts";
import type { Provider } from "../../providers/types.ts";
import { FATAL, pinnedPrefix, ProviderTurnError } from "./provider-turn.ts";
import type { RunContext } from "./run-context.ts";

export const COMPACTION_PROVISIONAL = { keepTurns: 3, minChars: 2_000, keepTail: 2, targetFraction: 0.5 } as const;

export function compactionTarget(cfg: GovernorConfig): number {
  return Math.floor(COMPACTION_PROVISIONAL.targetFraction * Math.min(cfg.reminderTokens, cfg.soonTokens ?? Infinity));
}

export function summarySender(rc: RunContext, provider: Provider, nodeId: string, signal: AbortSignal): SummarySend {
  return async (items) => {
    const prefix = pinnedPrefix(rc);
    const req = compile(prefix.bytes, items, {
      passBack: provider.capabilities.passBack,
      profile: rc.opts.profile,
      model: rc.opts.model,
    });
    const sessionHeader = rc.opts.profile?.sessionHeader;
    const sessionId = rc.sessionId ?? rc.persisted.sessionId ?? undefined;
    if (sessionHeader && sessionId) req.headers = { ...req.headers, [sessionHeader]: sessionId };
    let resp;
    try {
      resp = await assembleResponse(provider.send(req, signal), { toolNames: req.toolNames, idPrefix: "summary" });
    } catch (e) {
      if (signal.aborted) throw e;
      return { text: "", toolCalls: 0, error: e instanceof Error ? e.message : String(e) };
    }
    if (resp.error) {
      if (FATAL.has(resp.error.kind) || resp.error.kind === "aborted" || signal.aborted) {
        throw new ProviderTurnError(resp.error);
      }
      return { text: "", toolCalls: 0, error: resp.error.message };
    }
    const hop = resp.fallbacks[resp.fallbacks.length - 1];
    const sentBody = hop?.model !== undefined ? { ...req.body, model: hop.model } : req.body;
    const requestHash = sha256Hex(canonicalJson(sentBody));
    const model = (sentBody.model as string | undefined) ?? undefined;
    const providerId = hop?.to ?? provider.id;
    const echoedBroken = resp.brokenCalls.map((b) => ({ id: b.id, idGenerated: b.idGenerated, name: b.name ?? "unknown", args: {} }));
    const assistant: TranscriptItem = {
      kind: "assistant",
      text: resp.text,
      reasoning: resp.reasoning,
      toolCalls: [...resp.toolCalls, ...echoedBroken],
    };
    withEventTransaction(rc.db, () => {
      if (!prefix.stored) storeDbBlob(rc.db, prefix.bytes);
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
          prefixRef: prefix.ref,
          purpose: "summary",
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
          purpose: "summary",
        },
        {
          actor: "kernel",
          ...(resp.usage
            ? {
                tokensIn: resp.usage.inputTokens,
                tokensOut: resp.usage.outputTokens,
                ...(resp.usage.providerCostUsd !== undefined ? { costUsd: resp.usage.providerCostUsd } : {}),
              }
            : {}),
        },
      );
    });
    prefix.stored = true;
    return { text: resp.text, toolCalls: resp.toolCalls.length + resp.brokenCalls.length };
  };
}

export type CompactionRun =
  | { ok: true; result: CompactionResult; sessionId?: string }
  | { ok: false; reason: "summary_failed"; attempts: SummaryAttempt[] };

export async function runCompaction(
  rc: RunContext,
  provider: Provider,
  nodeId: string,
  level: 1 | 2 | 3,
  cfg: GovernorConfig,
  signal: AbortSignal,
): Promise<CompactionRun> {
  const sender = summarySender(rc, provider, nodeId, signal);
  let result: CompactionResult;
  try {
    result = await compact(rc.db, rc.runId, {
      prefixBytes: pinnedPrefix(rc).bytes,
      target: compactionTarget(cfg),
      mask: { keepTurns: COMPACTION_PROVISIONAL.keepTurns, minChars: COMPACTION_PROVISIONAL.minChars },
      keepTail: COMPACTION_PROVISIONAL.keepTail,
      label: summaryItemText,
      summarize: async (items, previous) => (await summarize(sender, items, previous)).text,
    });
  } catch (e) {
    if (e instanceof SummaryFailed) {
      appendEvent(rc.db, rc.runId, "governor.compaction_failed", { nodeId, level, attempts: e.attempts }, { actor: "kernel" });
      return { ok: false, reason: "summary_failed", attempts: e.attempts };
    }
    throw e;
  } finally {
    // A mask rewrite may have landed before a failed or thrown summary.
    rc.transcript = null;
  }
  let rotated: string | undefined;
  if (result.steps.some((s) => s.strategy === "summarize") && rc.opts.profile?.sessionHeader) {
    rotated = newSessionId(rc.opts.random ?? (() => entropySeed() / 2 ** 32));
    rc.sessionId = rotated;
  }
  if (result.steps.length > 0) {
    appendEvent(
      rc.db,
      rc.runId,
      "governor.compacted",
      { nodeId, level, steps: result.steps, tokens: result.tokens, underTarget: result.underTarget, ...(rotated ? { sessionId: rotated } : {}) },
      { actor: "kernel" },
    );
  }
  return rotated ? { ok: true, result, sessionId: rotated } : { ok: true, result };
}
