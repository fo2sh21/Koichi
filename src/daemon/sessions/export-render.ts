import { scrubSecrets } from "../../core/event-log.ts";
import type { EventItem } from "../../protocol/events.ts";

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

function stripOsc(text: string): string {
  const parts = text.split(`${ESC}]`);
  let out = parts[0] ?? "";
  for (const tail of parts.slice(1)) {
    const bel = tail.indexOf(BEL);
    const st = tail.indexOf(`${ESC}\\`);
    let cut = -1;
    if (bel >= 0 && st >= 0) cut = Math.min(bel, st + 1);
    else if (bel >= 0) cut = bel;
    else if (st >= 0) cut = st + 1;
    out += cut < 0 ? "" : tail.slice(cut + 1);
  }
  return out;
}

function stripEscapes(text: string): string {
  let out = stripOsc(text);
  out = out.replace(new RegExp(`${ESC}[()][0-9A-B]`, "g"), "");
  out = out.replace(new RegExp(`${ESC}[PX_^][\\s\\S]*?(?:${ESC}\\\\|${BEL})`, "g"), "");
  out = out.replace(new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g"), "");
  out = out.replace(new RegExp(`${ESC}[ME78c]`, "g"), "");
  let controls = "";
  for (let c = 0; c < 32; c++) {
    if (c === 9 || c === 10 || c === 13) continue;
    controls += String.fromCharCode(c);
  }
  controls += String.fromCharCode(127);
  return out
    .split("")
    .filter((ch) => !controls.includes(ch))
    .join("");
}

export function clean(text: string): string {
  const scrubbed = scrubSecrets(text);
  return stripEscapes(typeof scrubbed === "string" ? scrubbed : "");
}

export function itemText(item: EventItem): string | null {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
    case "reasoning":
    case "command.output":
      return item.text;
    case "error":
      return item.message;
    case "tool_call":
      return item.title;
    case "tool_result":
      return item.summary;
    case "turn.ended":
      return item.status;
    case "compaction":
      return `compacted ${item.before} to ${item.after}`;
    case "verifier":
      return item.detail;
    default:
      return null;
  }
}

export function renderMarkdown(item: EventItem): string | null {
  switch (item.type) {
    case "user_message":
      return `**User:**\n\n${item.text}`;
    case "assistant_message":
      return item.text;
    case "reasoning":
      return item.text
        .split("\n")
        .map((l) => `> ${l}`)
        .join("\n");
    case "tool_call":
      return `- ${item.tool}: ${item.title}`;
    case "tool_result": {
      const head = `- result [${item.status}] ${item.summary}`;
      const edit = item.edit ? ` ${item.edit.path} +${item.edit.added} -${item.edit.removed}` : "";
      const exit = item.exitCode !== undefined ? ` (exit ${item.exitCode})` : "";
      const body = item.output ? `\n\n    ${item.output.split("\n").join("\n    ")}` : "";
      return `${head}${edit}${exit}${body}`;
    }
    case "ask.opened":
      return `- ask [${item.kind}]: ${item.title}`;
    case "ask.resolved":
      return `- ask ${item.askId} resolved: ${item.decision}`;
    case "turn.ended":
      return `*turn ${item.status}${item.reason ? `: ${item.reason}` : ""}*`;
    case "compaction":
      return `*compacted context from ${item.before} to ${item.after} items*`;
    case "command.output":
      return `*${item.name}*\n\n    ${item.text.split("\n").join("\n    ")}`;
    case "verifier":
      return `*verifier ${item.passed ? "passed" : "failed"}: ${item.detail}*`;
    case "error":
      return `*error: ${item.message}*`;
    default:
      return null;
  }
}
