import { postChat, type HttpResponse } from "../http.ts";
import type { Probe, ProbeContext, ProbeResult } from "../types.ts";

function responseText(res: HttpResponse): string {
  if (res.text !== undefined) return res.text;
  if (res.json !== undefined) return JSON.stringify(res.json);
  return "";
}

export const maxTokensProbe: Probe = {
  name: "max-tokens",
  async run(ctx: ProbeContext): Promise<ProbeResult> {
    const baseBody = {
      model: ctx.model,
      messages: [{ role: "user", content: "Reply with OK" }],
    };

    const r1 = await postChat(ctx, { ...baseBody, max_completion_tokens: 16 }, { stream: false });
    const r2 = await postChat(ctx, { ...baseBody, max_tokens: 16 }, { stream: false });

    if (r1.status === 200 && r2.status === 200) {
      return { status: "pass", observed: { maxTokensField: "max_tokens" } };
    }
    if (r1.status === 200) {
      return { status: "pass", observed: { maxTokensField: "max_completion_tokens" } };
    }
    if (r2.status === 200) {
      return { status: "pass", observed: { maxTokensField: "max_tokens" } };
    }

    const r1Rejected = r1.status === 400 && /\bmax_completion_tokens\b/i.test(responseText(r1));
    const r2Rejected = r2.status === 400 && /\bmax_tokens\b/i.test(responseText(r2));

    if (r1Rejected && !r2Rejected) {
      return {
        status: "pass",
        detail: "400 rejected max_completion_tokens",
        observed: { maxTokensField: "max_tokens" },
      };
    }
    if (r2Rejected && !r1Rejected) {
      return {
        status: "pass",
        detail: "400 rejected max_tokens",
        observed: { maxTokensField: "max_completion_tokens" },
      };
    }

    if (r1.status === 0 && r2.status === 0) {
      return {
        status: "error",
        detail: r1.error ?? r2.error ?? "HTTP 0",
      };
    }

    return {
      status: "fail",
      detail: `max_completion_tokens: HTTP ${r1.status}; max_tokens: HTTP ${r2.status}`,
    };
  },
};
