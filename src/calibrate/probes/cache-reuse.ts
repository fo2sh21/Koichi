import { postChat, type HttpResponse } from "../http.ts";
import type { Probe, ProbeContext, ProbeResult } from "../types.ts";
import { isRecord, withMaxTokens } from "./tool-helpers.ts";
import { buildWordFiller, extractCachedField, extractUsageTokens } from "./usage-helpers.ts";

const PREFIX_TOKENS = 2000;
const CHARS_PER_TOKEN = 4;

function checkHttpFailure(res: HttpResponse): ProbeResult | null {
  if (res.status === 0) {
    return { status: "error", detail: res.error ?? "HTTP 0" };
  }
  if (res.status >= 500) {
    return { status: "error", detail: `HTTP ${res.status}` };
  }
  if (res.status < 200 || res.status >= 300) {
    return { status: "fail", detail: `HTTP ${res.status}` };
  }
  if (res.error === "invalid_json" || !isRecord(res.json)) {
    return { status: "error", detail: res.error ?? "invalid JSON response" };
  }
  return null;
}

function classifyCachedInsideInput(
  p1: number,
  p2: number,
  c1: number,
  c2: number,
): boolean | undefined {
  const expectedDrop = c2 - c1;
  const tol = Math.max(25, Math.round(Math.abs(expectedDrop) * 0.15));
  if (expectedDrop <= tol) {
    return undefined;
  }

  const diffSame = Math.abs(p1 - p2);
  const diffDrop = Math.abs(p1 - p2 - expectedDrop);

  const looksInside = diffSame <= tol && diffDrop > tol && c2 <= p2;
  const looksOutside = diffDrop <= tol && diffSame > tol;

  if (looksInside && !looksOutside) return true;
  if (looksOutside && !looksInside) return false;
  return undefined;
}

export const cacheReuseProbe: Probe = {
  name: "cache-reuse",
  async run(ctx: ProbeContext): Promise<ProbeResult> {
    const prefix = buildWordFiller(PREFIX_TOKENS * CHARS_PER_TOKEN);
    const baseOpts = {
      model: ctx.model,
      ...withMaxTokens(ctx, 16),
    };

    const r1 = await postChat(
      ctx,
      {
        ...baseOpts,
        messages: [
          { role: "system", content: prefix },
          { role: "user", content: "Reply with alpha." },
        ],
      },
      { stream: false },
    );
    const err1 = checkHttpFailure(r1);
    if (err1) return err1;

    const r2 = await postChat(
      ctx,
      {
        ...baseOpts,
        messages: [
          { role: "system", content: prefix },
          { role: "user", content: "Reply with beta." },
        ],
      },
      { stream: false },
    );
    const err2 = checkHttpFailure(r2);
    if (err2) return err2;

    const u1 = extractUsageTokens(r1.json);
    const u2 = extractUsageTokens(r2.json);
    if (!u2.hasUsage || u2.promptTokens === undefined) {
      return { status: "unsupported", detail: "no usage.prompt_tokens reported" };
    }

    const c2Info = extractCachedField(r2.json);
    if (!c2Info || c2Info.value <= 0) {
      return { status: "pass", observed: { cacheReuse: false } };
    }

    const observed: Record<string, unknown> = { cacheReuse: true };
    if (u1.promptTokens !== undefined) {
      const c1Info = extractCachedField(r1.json, c2Info.path);
      const inside = classifyCachedInsideInput(
        u1.promptTokens,
        u2.promptTokens,
        c1Info?.value ?? 0,
        c2Info.value,
      );
      if (inside !== undefined) {
        observed.cachedInsideInput = inside;
      }
    }

    return { status: "pass", observed };
  },
};
