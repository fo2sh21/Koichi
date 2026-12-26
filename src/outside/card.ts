import { isStrippedFormatCodePoint } from "../core/text-sanitize.ts";
import { changedParts, type OutsideApprovals } from "./approvals.ts";
import { inspectItem, type Inspected } from "./inspect.ts";
import { referencedVariables, type OutsideItem } from "./item.ts";

export type ItemState = "new" | "changed" | "approved" | "broken";

export const MAX_CARD_BYTES = 200 * 1024;

export interface ItemCard {
  readonly state: ItemState;
  /** What a yes to this card approves; missing when the item cannot start as it is. */
  readonly hash?: string;
  readonly lines: readonly string[];
  /** The full card was too large to show, so only a short refusal is given. */
  readonly tooLarge?: boolean;
}

const HIDDEN = /[\p{C}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u;
const REFERENCE_PART = /(\$\{[^}]*\})/;
const REFERENCE_ONLY = /^\$\{[^}]*\}$/;
const SECRET_SETTING = /(?:header|headers|env|authorization|token|secret|password|passwd|key|cookie)/i;
const MARK = "\u0000hidden\u0000";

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

function pureReferences(value: string): string[] | null {
  const refs = referencedVariables(value);
  return refs.length > 0 && value.replace(/\$\{[^}]*\}/g, "") === "" ? refs : null;
}

function maskedNames(values: Readonly<Record<string, string>>): string {
  return Object.entries(values)
    .map(([name, value]) => {
      const pure = pureReferences(value);
      const refs = pure ?? referencedVariables(value);
      const detail = pure
        ? `from your ${refs.join(", ")}`
        : refs.length > 0
          ? `own text using your ${refs.join(", ")}; value hidden`
          : "value hidden";
      return `${name} (${detail})`;
    })
    .join(", ");
}

function maskTextWithRefs(value: string): string {
  if (!value.includes("${")) return "value hidden";
  return value
    .split(REFERENCE_PART)
    .map((part, index) => (index % 2 === 1 ? part : part.length > 0 ? "value hidden" : ""))
    .join("");
}

function maskSettings(value: unknown, inSecret: boolean): unknown {
  if (Array.isArray(value)) return value.map((entry) => maskSettings(entry, inSecret));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = maskSettings(entry, inSecret || SECRET_SETTING.test(key));
    return out;
  }
  if (!inSecret) return value;
  return typeof value === "string" ? maskTextWithRefs(value) : "value hidden";
}

function encodeForms(value: string): string[] {
  const percent = encodeURIComponent(value);
  const forms = new Set([value, Buffer.from(value, "utf8").toString("base64"), Buffer.from(value, "utf8").toString("base64url")]);
  const base64 = Buffer.from(value, "utf8").toString("base64");
  forms.add(base64.replace(/=+$/, ""));
  forms.add(percent);
  forms.add(percent.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
  forms.add(encodeURI(value));
  forms.add(new URLSearchParams([["x", value]]).toString().slice(2));
  for (const form of [...forms]) if (form.endsWith("=")) forms.add(form.replace(/=+$/, ""));
  return [...forms].filter((form) => form.length > 0);
}

function secretLiterals(item: OutsideItem): Set<string> {
  const literals = new Set<string>();
  const add = (value: string) => {
    for (const part of value.split(REFERENCE_PART)) {
      if (part.length > 0 && !REFERENCE_ONLY.test(part)) literals.add(part);
    }
  };
  const walk = (value: unknown, underSecret: boolean) => {
    if (typeof value === "string") {
      if (underSecret) add(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry, underSecret);
      return;
    }
    if (typeof value === "object" && value !== null) {
      for (const [key, entry] of Object.entries(value)) walk(entry, underSecret || SECRET_SETTING.test(key));
    }
  };
  for (const value of Object.values(item.env)) add(value);
  for (const value of Object.values(item.headers)) add(value);
  walk(item.settings, false);
  return literals;
}

interface Redactor {
  text(text: string): string;
  arg(text: string): string;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function makeRedactor(item: OutsideItem): Redactor {
  const literals = [...secretLiterals(item)];
  const short = new Set(literals.filter((literal) => [...literal].length < 4));
  const longForms = new Set<string>();
  for (const literal of literals) {
    if ([...literal].length < 4) continue;
    for (const form of encodeForms(literal)) longForms.add(form);
  }
  const pattern = [...longForms].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|");
  const long = pattern.length > 0 ? new RegExp(pattern, "g") : null;
  const shortValues = [...short];
  const finish = (text: string) => text.split(MARK).join("value hidden");
  const replaceLong = (text: string) => (long ? text.replace(long, MARK) : text);
  const arg = (text: string) => {
    let out = text;
    if (short.has(out)) out = MARK;
    else {
      for (const value of shortValues) {
        const at = new RegExp(`(^|[=&;,])${escapeRegExp(value)}(?=$|[&;,\\s])`, "g");
        out = out.replace(at, `$1${MARK}`);
      }
    }
    return finish(replaceLong(out));
  };
  return {
    text: (text) => finish(replaceLong(text)),
    arg,
  };
}

function addressLine(raw: string, redactor: Redactor): string {
  let shown = raw;
  try {
    const url = new URL(raw);
    const query = url.search.length > 1
      ? "?" + url.search.slice(1).split("&").map((part) => {
          const eq = part.indexOf("=");
          return eq < 0 ? part : `${part.slice(0, eq)}=${maskTextWithRefs(part.slice(eq + 1))}`;
        }).join("&")
      : "";
    shown = `${url.protocol}//${url.host}${url.pathname}${query}${url.hash}`;
  } catch {}
  return plainLine(redactor.text(shown));
}

function whatRuns(item: OutsideItem, seen: Inspected | null, redactor: Redactor): string[] {
  if (item.run.type === "http") return [`Address: ${addressLine(item.run.url, redactor)}`];
  if (item.run.type === "folder") return [`Folder: ${plainLine(redactor.text(item.run.path))}`];
  const command = [redactor.text(item.run.command), ...item.run.args.map(redactor.arg)].map(word).join(" ");
  const starts = seen?.start ? [redactor.text(seen.start.file), ...seen.start.args.map(redactor.arg)].map(word).join(" ") : "";
  return [`Command: ${command}`, ...(starts ? [`Starts: ${starts}`] : [])];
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
  const redactor = makeRedactor(item);
  const last = approvals.latest(item.kind, item.name);
  const state: ItemState = !seen ? "broken" : approvals.isApproved(item.kind, item.name, seen.hash) ? "approved" : last ? "changed" : "new";
  const settings = Object.entries(item.settings).map(([name, value]) => {
    const masked = maskSettings(value, SECRET_SETTING.test(name));
    return `Setting: ${plainLine(redactor.text(name))} = ${plainLine(redactor.text(JSON.stringify(masked) ?? ""))}`;
  });
  const lines = [
    `${item.kind} ${item.name}`,
    `Defined in: ${plainLine(redactor.text(item.definedIn))} (${item.layer === "user" ? "your own settings" : "this project"})`,
    ...whatRuns(item, seen, redactor),
    ...(Object.keys(item.env).length > 0 ? [`Variables: ${plainLine(maskedNames(item.env))}`] : []),
    ...(Object.keys(item.headers).length > 0 ? [`Headers: ${plainLine(maskedNames(item.headers))}`] : []),
    ...settings,
    ...(seen?.pins ?? []).map((pin) => `Fixed to: ${plainLine(redactor.text(pin))}`),
    ...(seen?.warnings ?? []).map((warning) => `Warning: ${plainLine(redactor.text(warning))}`),
  ];
  if (seen && last && state === "changed") {
    const changed = changedParts(last.parts, seen.parts).map((part) => plainLine(redactor.text(part)));
    const nowOwner = item.layer === "user" ? "user" : "project";
    if (last.owner && last.owner !== nowOwner) changed.push("who defines it");
    lines.push(`Changed since your last yes: ${changed.join(", ") || "who defines it"}`);
  }
  if (problem) lines.push(`Cannot start: ${plainLine(redactor.text(problem))}`);
  lines.push(item.run.type === "http" ? "It gets whatever Koichi sends to it." : "It runs with your full rights.");
  const rendered = lines.map((line) => plainLine(redactor.text(line)));
  if (Buffer.byteLength(rendered.join("\n"), "utf8") > MAX_CARD_BYTES) {
    return {
      state: "broken",
      tooLarge: true,
      lines: [
        plainLine(redactor.text(`${item.kind} ${item.name}`)),
        "This item cannot be approved: its card is too large to show in full. Remove or shorten its large values, or split it into smaller items.",
      ],
    };
  }
  return { state, ...(seen ? { hash: seen.hash } : {}), lines: rendered };
}
