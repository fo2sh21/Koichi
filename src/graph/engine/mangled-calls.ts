import { appendEvent } from "../../core/event-log.ts";
import { capRawStash } from "../../core/transcript.ts";
import type { BrokenToolCall } from "../../providers/types.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import { rcRegistry, type RunContext } from "./run-context.ts";

export const TRUNCATED_ARGS_MESSAGE =
  "tool call arguments were cut off at the output limit; send it in smaller pieces (for example several edit_file calls, or write_file in parts)";

export const TEXT_TOOL_CALL_NOTE = "You wrote a tool call as text; it was not run. Use a real tool call.";

export const TEXT_TOOL_CALL_EVENT = "turn.text_tool_call_detected";

const INVOKE_NAME = /<invoke\s+name\s*=\s*(?:"([^"]+)"|'([^']+)')/;

const NAME_IN_JSON = /"(?:name|tool)"\s*:\s*"([^"]+)"/;

const BRACE_SPAN = /\{(?:[^{}]|\{[^{}]*\}){0,2000}\}/g;

function knownInSegment(segment: string, isKnown: (name: string) => boolean): string | null {
  const m = NAME_IN_JSON.exec(segment);
  if (!m) return null;
  const name = m[1]!;
  return isKnown(name) ? name : null;
}

export function detectTextToolCall(text: string, isKnown: (name: string) => boolean): string | null {
  const inv = INVOKE_NAME.exec(text);
  if (inv) {
    const name = inv[1] ?? inv[2] ?? "";
    if (name !== "" && isKnown(name)) return name;
  }
  const funcOpen = text.indexOf("<function_calls");
  if (funcOpen !== -1) {
    const funcClose = text.indexOf("</function_calls>", funcOpen);
    const segment = funcClose === -1 ? text.slice(funcOpen, funcOpen + 2000) : text.slice(funcOpen, funcClose);
    const hit = knownInSegment(segment, isKnown);
    if (hit) return hit;
  }
  const tagOpen = text.indexOf("<tool_call>");
  if (tagOpen !== -1) {
    const tagClose = text.indexOf("</tool_call>", tagOpen);
    const segment = tagClose === -1 ? text.slice(tagOpen, tagOpen + 2000) : text.slice(tagOpen, tagClose);
    const hit = knownInSegment(segment, isKnown);
    if (hit) return hit;
  }
  let idx = 0;
  while (true) {
    const open = text.indexOf("```", idx);
    if (open === -1) break;
    let start = open + 3;
    const head = text.slice(start, start + 16);
    const nl = head.indexOf("\n");
    if (nl !== -1 && /^\s*(json)?\s*$/.test(head.slice(0, nl))) start += nl + 1;
    const close = text.indexOf("```", start);
    const hit = knownInSegment(close === -1 ? text.slice(start, start + 2000) : text.slice(start, close), isKnown);
    if (hit) return hit;
    idx = close === -1 ? text.length : close + 3;
  }
  for (const m of text.matchAll(BRACE_SPAN)) {
    const span = m[0];
    if (!span.includes('"tool"') || !span.includes('"args"')) continue;
    const nm = /"tool"\s*:\s*"([^"]+)"/.exec(span);
    if (nm && isKnown(nm[1]!)) return nm[1]!;
  }
  return null;
}

export function brokenResultText(broken: BrokenToolCall): string {
  if (broken.truncated === true && broken.name !== undefined) return TRUNCATED_ARGS_MESSAGE;
  const base = `malformed tool call: ${broken.error}`;
  if (broken.raw === undefined || broken.raw === "") return base;
  return `${base} (args: ${capRawStash(broken.raw)})`;
}

export function noteTextToolCall(rc: RunContext, nodeId: string, text: string): string | null {
  const found = detectTextToolCall(text, (name) => rcRegistry(rc).tools.has(name));
  if (found === null) return null;
  rc.pendingNotes.push({ source: "harness", item: { kind: "note", text: TEXT_TOOL_CALL_NOTE } });
  withLogWriteRetry(TEXT_TOOL_CALL_EVENT, () =>
    appendEvent(rc.db, rc.runId, TEXT_TOOL_CALL_EVENT, { nodeId, tool: found }, { actor: "kernel" }),
  );
  return found;
}
