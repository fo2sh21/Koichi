import { isStrippedFormatCodePoint } from "../core/text-sanitize.ts";
import { changedParts, type OutsideApprovals } from "./approvals.ts";
import { inspectItem, type Inspected } from "./inspect.ts";
import { referencedVariables, type OutsideItem } from "./item.ts";

export type ItemState = "new" | "changed" | "approved" | "broken";

export interface ItemCard {
  readonly state: ItemState;
  /** What a yes to this card approves; missing when the item cannot start as it is. */
  readonly hash?: string;
  readonly lines: readonly string[];
}

const HIDDEN = /[\p{C}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u;

/** Outside text stays on its own line, and a hidden character is shown and never dropped: what is read is what runs. */
export function plainLine(text: string): string {
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    out += HIDDEN.test(ch) || isStrippedFormatCodePoint(cp) ? `\\u{${cp.toString(16)}}` : ch;
  }
  return out;
}

function word(text: string): string {
  return plainLine(/^[\w@%+=:,./\\~^-]+$/.test(text) ? text : `"${text.replace(/[\\"]/g, "\\$&")}"`);
}

function maskedNames(values: Readonly<Record<string, string>>): string {
  return Object.entries(values)
    .map(([name, value]) => {
      const from = referencedVariables(value);
      return `${name} (${from.length > 0 ? `from your ${from.join(", ")}` : "value hidden"})`;
    })
    .join(", ");
}

function whatRuns(item: OutsideItem, seen: Inspected | null): string[] {
  if (item.run.type === "http") return [`Address: ${plainLine(item.run.url)}`];
  if (item.run.type === "folder") return [`Folder: ${plainLine(item.run.path)}`];
  const command = [item.run.command, ...item.run.args].map(word).join(" ");
  return [`Command: ${command}`, ...(seen?.start ? [`Starts: ${[seen.start.file, ...seen.start.args].map(word).join(" ")}`] : [])];
}

/** The one place that writes the question, so that every client shows a person the same words. */
export function itemCard(item: OutsideItem, approvals: OutsideApprovals, opts: { projectRoot: string; env?: NodeJS.ProcessEnv }): ItemCard {
  let seen: Inspected | null = null;
  let problem = "";
  try {
    seen = inspectItem(item, opts);
  } catch (e) {
    problem = e instanceof Error ? e.message : String(e);
  }
  const last = approvals.latest(item.kind, item.name);
  const state: ItemState = !seen ? "broken" : approvals.isApproved(item.kind, item.name, seen.hash) ? "approved" : last ? "changed" : "new";
  const settings = Object.entries(item.settings).map(([name, value]) => `Setting: ${plainLine(name)} = ${plainLine(JSON.stringify(value) ?? "")}`);
  const lines = [
    `${item.kind} ${item.name}`,
    `Defined in: ${plainLine(item.definedIn)} (${item.layer === "user" ? "your own settings" : "this project"})`,
    ...whatRuns(item, seen),
    ...(Object.keys(item.env).length > 0 ? [`Variables: ${plainLine(maskedNames(item.env))}`] : []),
    ...(Object.keys(item.headers).length > 0 ? [`Headers: ${plainLine(maskedNames(item.headers))}`] : []),
    ...settings,
    ...(seen?.pins ?? []).map((pin) => `Fixed to: ${plainLine(pin)}`),
    ...(seen?.warnings ?? []).map((warning) => `Warning: ${plainLine(warning)}`),
  ];
  if (seen && last && state === "changed") {
    const changed = changedParts(last.parts, seen.parts).map(plainLine);
    const nowOwner = item.layer === "user" ? "user" : "project";
    if (last.owner && last.owner !== nowOwner) changed.push("who defines it");
    lines.push(`Changed since your last yes: ${changed.join(", ") || "who defines it"}`);
  }
  if (problem) lines.push(`Cannot start: ${plainLine(problem)}`);
  lines.push(item.run.type === "http" ? "It gets whatever Koichi sends to it." : "It runs with your full rights.");
  return { state, ...(seen ? { hash: seen.hash } : {}), lines };
}
