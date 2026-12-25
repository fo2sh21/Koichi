import { canonicalJson } from "../core/jcs.ts";
import type { TranscriptItem } from "../core/transcript.ts";
import type { PinnedPrefix } from "./compiler.ts";

const RESULT_CAP = 4_000;
const RESULT_HEAD = 1_500;

function render(item: TranscriptItem): string {
  switch (item.kind) {
    case "user_text":
      return `USER: ${item.text}`;
    case "attachment":
      return `USER ATTACHMENT: ${item.name}`;
    case "assistant":
      return [`ASSISTANT: ${item.text}`, ...item.toolCalls.map((c) => `CALL ${c.name} ${JSON.stringify(c.args ?? {})}`)].join("\n");
    case "tool_result": {
      const extra = item.content.length - RESULT_CAP;
      const body = extra > 0 ? `${item.content.slice(0, RESULT_HEAD)}\n[${extra} chars cut from the middle]\n${item.content.slice(RESULT_HEAD + extra)}` : item.content;
      return `RESULT ${item.ok ? "ok" : "error"}: ${body}`;
    }
    case "prior_context":
    case "summary":
      return `EARLIER SUMMARY:\n${item.text}`;
    case "note":
      return `HARNESS NOTE: ${item.text}`;
  }
}

export function flattenForSummary(items: readonly TranscriptItem[]): TranscriptItem[] {
  const log = items.map(render).join("\n\n");
  return [{ kind: "prior_context", text: `The conversation so far, as a plain-text log. CALL lines are tool calls already made.\n\n${log}` }];
}

const SUMMARIZER_SYSTEM = [
  "You summarize the log of a coding agent's work so the agent can continue from your summary alone.",
  "You have no tools and cannot act on the task. Reply with the summary text only.",
].join(" ");

export function summarizerPrefix(): string {
  return canonicalJson({ system: SUMMARIZER_SYSTEM, tools: [] } satisfies PinnedPrefix);
}
