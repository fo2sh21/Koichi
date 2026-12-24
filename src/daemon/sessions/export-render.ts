import { scrubSecrets } from "../../core/event-log.ts";
import { sanitizeText } from "../../client/sanitize.ts";
import { EventItem } from "../../protocol/events.ts";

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
  const sanitized = sanitizeText(stripEscapes(typeof scrubbed === "string" ? scrubbed : ""));
  const rescrubbed = scrubSecrets(sanitized);
  return typeof rescrubbed === "string" ? rescrubbed : "";
}

function cleanStrings(value: unknown): unknown {
  if (typeof value === "string") return clean(value);
  if (Array.isArray(value)) return value.map(cleanStrings);
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = cleanStrings(v);
    return out;
  }
  return value;
}

export function scrubExportItem(item: EventItem): EventItem | null {
  const checked = EventItem.safeParse(scrubSecrets(cleanStrings(item)));
  return checked.success ? checked.data : null;
}

export function renderMarkdown(item: EventItem): string | null {
  switch (item.type) {
    case "user_message":
      return `**User:**\n\n${item.text}`;
    case "assistant_message":
      return item.text;
    case "reasoning":
      return null;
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
      return `- ask ${item.askId} resolved: ${item.decision}${item.reason ? `: ${item.reason}` : ""}`;
    case "action.held":
      return `- held for a person: ${item.title}${item.reason ? ` (${item.reason})` : ""}`;
    case "held.answered":
      return `- held call ${item.heldId} answered: ${item.decision}${item.reason ? `: ${item.reason}` : ""}`;
    case "tool.reviewed":
      return `- reviewer [${item.verdict}]: ${item.reason}`;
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
