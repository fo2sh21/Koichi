import { storeDbBlob } from "../../core/db-blobs.ts";
import { appendEvent, budgetWindowStatus, withEventTransaction } from "../../core/event-log.ts";
import { canonicalJson } from "../../core/jcs.ts";
import { sha256Hex } from "../../core/state-dir.ts";
import { ingestTranscriptItems, type TranscriptItem } from "../../core/transcript.ts";
import { summarizerPrefix } from "../../context/summary-flatten.ts";
import { assembleResponse, buildAssistantItem } from "../../providers/assemble.ts";
import type { Provider } from "../../providers/types.ts";
import { markDistinctProgress, markStreamActivity } from "./guards.ts";
import { compileRunRequest, isFatalProviderError, isUnknownTurnCost, pinnedPrefix, pinnedSession, ProviderTurnError, responsePromptTokens } from "./provider-turn.ts";
import type { RunContext } from "./run-context.ts";

export interface BudgetedSendOptions {
  noTools?: boolean;
  purpose: string;
  idPrefix: string;
  stripThinking?: boolean;
  system?: string;
  model?: string;
  maxOutputTokens?: number;
  signal?: AbortSignal;
  fatalThrows?: boolean;
}

export interface BudgetedSendResult {
  text: string;
  model: string;
  toolCalls: number;
  error?: string;
  stop?: boolean;
  transportError?: boolean;
}

function noToolsPrefixRef(system?: string): { ref: string; bytes: string; stored: boolean } {
  const bytes = system !== undefined ? canonicalJson({ system, tools: [] }) : summarizerPrefix();
  return { ref: sha256Hex(Buffer.from(bytes, "utf8")), bytes, stored: false };
}

export async function sendBudgetedCall(
  rc: RunContext,
  provider: Provider,
  nodeId: string,
  items: readonly TranscriptItem[],
  baseSignal: AbortSignal,
  opts: BudgetedSendOptions,
): Promise<BudgetedSendResult> {
  if (budgetWindowStatus(rc.db, rc.runId, { notifyOnly: rc.opts.notifyOnly }).shouldPause) {
    return { text: "", model: "", toolCalls: 0, error: "budget threshold reached", stop: true, transportError: true };
  }
  const signal = opts.signal ? AbortSignal.any([baseSignal, opts.signal]) : baseSignal;
  const prefix = opts.noTools === true ? noToolsPrefixRef(opts.system) : pinnedPrefix(rc);
  const strip = opts.stripThinking ? items.length : undefined;
  const req = compileRunRequest(rc, provider, items, prefix, strip);
  if (opts.model !== undefined) {
    req.body = { ...req.body, model: opts.model };
  }
  if (opts.maxOutputTokens !== undefined) {
    const field = rc.opts.profile?.maxTokensField ?? "max_tokens";
    req.body = { ...req.body, [field]: opts.maxOutputTokens };
  }
  const sessionHeader = rc.opts.profile?.sessionHeader;
  const sessionId = sessionHeader ? pinnedSession(rc) : undefined;
  if (sessionHeader && sessionId) req.headers = { ...req.headers, [sessionHeader]: sessionId };

  let resp;
  try {
    resp = await assembleResponse(provider.send(req, signal), {
      toolNames: req.toolNames,
      idPrefix: opts.idPrefix,
      onDelta: () => markStreamActivity(rc),
    });
  } catch (e) {
    if (baseSignal.aborted) throw e;
    return { text: "", model: "", toolCalls: 0, error: e instanceof Error ? e.message : String(e), transportError: true };
  }
  if (resp.error) {
    if (opts.fatalThrows !== false && (isFatalProviderError(resp.error) || resp.error.kind === "aborted" || baseSignal.aborted)) {
      throw new ProviderTurnError(resp.error);
    }
    return { text: "", model: "", toolCalls: 0, error: resp.error.message, transportError: true };
  }

  const hop = resp.fallbacks[resp.fallbacks.length - 1];
  const promptTokens = responsePromptTokens(resp.usage, rc.opts.profile, hop);
  const sentBody = hop?.model !== undefined ? { ...req.body, model: hop.model } : req.body;
  const requestHash = sha256Hex(canonicalJson(sentBody));
  const model = (sentBody.model as string | undefined) ?? "";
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
        purpose: opts.purpose,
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
        purpose: opts.purpose,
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
  return {
    text: resp.text,
    model: model || providerId,
    toolCalls: resp.toolCalls.length + resp.brokenCalls.length,
    ...(stop ? { stop: true } : {}),
  };
}
