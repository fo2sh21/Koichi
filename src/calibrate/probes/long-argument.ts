import { postChat } from "../http.ts";
import type { Probe, ProbeContext, ProbeResult } from "../types.ts";
import { extractFirstChoice, isRecord, parseMessageCalls, withMaxTokens, WRITE_NOTE_TOOL } from "./tool-helpers.ts";

export const LONG_ARGUMENT_TEXT = Array.from(
  { length: 45 },
  (_, i) => `Line ${String(i + 1).padStart(2, "0")}: calibration payload block for long argument verification.`,
).join("\n");

export const longArgumentProbe: Probe = {
  name: "long-argument",
  async run(ctx: ProbeContext): Promise<ProbeResult> {
    const res = await postChat(
      ctx,
      {
        model: ctx.model,
        messages: [
          {
            role: "user",
            content: `Call the write_note tool with the following text verbatim:\n\n${LONG_ARGUMENT_TEXT}`,
          },
        ],
        tools: [WRITE_NOTE_TOOL],
        ...withMaxTokens(ctx, 2048),
      },
      { stream: false },
    );

    if (res.status === 0) {
      return { status: "error", detail: res.error ?? "HTTP 0" };
    }
    if (res.status >= 500) {
      return { status: "error", detail: `HTTP ${res.status}` };
    }
    if (res.status < 200 || res.status >= 300) {
      return { status: "fail", detail: `HTTP ${res.status}` };
    }

    const choice = extractFirstChoice(res.json);
    if (res.error === "invalid_json" || !choice) {
      return { status: "error", detail: res.error ?? "missing choices[0].message" };
    }

    if (choice.finishReason === "length") {
      return { status: "fail", detail: "truncated", observed: { longArgumentOk: false } };
    }

    const parsed = parseMessageCalls(choice.message, choice.finishReason, ["write_note"]);
    const call = parsed.calls.find((c) => c.name === "write_note");
    if (!call) {
      const detail = parsed.broken[0]?.error ?? "no write_note call returned";
      return { status: "fail", detail, observed: { longArgumentOk: false } };
    }

    const text = isRecord(call.args) ? call.args.text : undefined;
    if (typeof text !== "string") {
      return { status: "fail", detail: "missing text argument", observed: { longArgumentOk: false } };
    }

    if (text.length >= LONG_ARGUMENT_TEXT.length * 0.9) {
      return { status: "pass", observed: { longArgumentOk: true } };
    }

    return {
      status: "fail",
      detail: `argument too short (${text.length}/${LONG_ARGUMENT_TEXT.length})`,
      observed: { longArgumentOk: false },
    };
  },
};
