import { isStrippedFormatCodePoint } from "../core/text-sanitize.ts";
import { scrubSecretValuesOnlyWithFlag } from "../core/scrub.ts";
import { changedParts, type OutsideApprovals } from "./approvals.ts";
import { inspectItem, type Inspected } from "./inspect.ts";
import { referencedVariables, type OutsideItem } from "./item.ts";
import { urlSecretValues } from "./masked-values.ts";

export type ItemState = "new" | "changed" | "approved" | "broken";

export const MAX_CARD_BYTES = 200 * 1024;

export interface ItemCard {
  readonly state: ItemState;
  /** What a yes to this card approves; missing when the item cannot start as it is. */
  readonly hash?: string;
  readonly programDigest?: string;
  readonly lines: readonly string[];
  /** The full card was too large to show, so only a short refusal is given. */
  readonly tooLarge?: boolean;
}

const HIDDEN = /[\p{C}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u;
const REFERENCE_PART = /(\$\{[^}]*\})/;
const REFERENCE_ONLY = /^\$\{[^}]*\}$/;
const SECRET_SETTING = /(?:header|headers|env|authorization|token|secret|password|passwd|key|cookie)/i;
const MARK = "\u0000hidden\u0000";
const REDACTED_VALUE = "[REDACTED:VALUE]";
const WARNING_TAIL = ", so what runs can change without a new question";
const ADDRESS_LOGIN = /(:[\\/]{2})[^\s\\/?#]*@/g;
const PROJECT_TAIL = "; a project item must name one";
const FIXED_PROBLEMS = new Set([
  "no container image with a @sha256 digest right after its simple flags",
  "a Python module started with -m has no version",
  "no package is named",
]);
const PROBLEM_TAILS = [
  " runs a command that cannot be checked; name the program itself",
  " before the package name is not understood",
  " has no value",
  " has no exact version",
];
const PART_PREFIXES = ["argument ", "variable ", "header ", "setting ", "file ", "path ", "not covered "];
const NAMED_PATH_WARNING = /^(variable|argument) (\S+) names (.*), which can change without a new question; list it under code to have it checked$/;
const HOOK_SUMMARY_KEYS = new Set(["job", "on", "tools", "timeoutSeconds"]);
const HOOK_DEFAULT_SECONDS: Readonly<Record<string, number>> = { notify: 10, bodyguard: 10, janitor: 30 };
const SCRIPT_PREVIEW_LINES = 3;

/** Outside text stays on its own line, and a hidden character is shown and never dropped: what is read is what runs. */
export function plainLine(text: string): string {
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    out += HIDDEN.test(ch) || isStrippedFormatCodePoint(cp) ? `\\u{${cp.toString(16)}}` : ch;
  }
  return out;
}

interface Shown {
  readonly text: string;
  readonly hidden: boolean;
}

interface Redactor {
  text(text: string): Shown;
  arg(text: string): Shown;
}

interface CardLine {
  readonly text: string;
  readonly hidden: boolean;
}

function word(text: string): string {
  return /^[\w@%+=:,./\\~^-]+$/.test(text) ? text : `"${text.replace(/[\\"]/g, "\\$&")}"`;
}

function pureReferences(value: string): string[] | null {
  const refs = referencedVariables(value);
  return refs.length > 0 && value.replace(/\$\{[^}]*\}/g, "") === "" ? refs : null;
}

function maskedNames(values: Readonly<Record<string, string>>, redactor: Redactor): string {
  return Object.entries(values)
    .map(([name, value]) => {
      const pure = pureReferences(value);
      const refs = pure ?? referencedVariables(value);
      const detail = pure
        ? `from your ${refs.map((ref) => redactor.text(ref).text).join(", ")}`
        : refs.length > 0
          ? `own text using your ${refs.map((ref) => redactor.text(ref).text).join(", ")}; value hidden`
          : "value hidden";
      return `${redactor.text(name).text} (${detail})`;
    })
    .join(", ");
}

function maskedSecretText(value: string, redactor: Redactor): string {
  if (!value.includes("${")) return "value hidden";
  return value
    .split(REFERENCE_PART)
    .map((part, index) => (index % 2 === 1 ? redactor.text(part).text : part.length > 0 ? "value hidden" : ""))
    .join("");
}

function settingJSON(value: unknown, inSecret: boolean, redactor: Redactor): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => (entry === undefined ? "null" : settingJSON(entry, inSecret, redactor))).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(redactor.text(key).text)}:${settingJSON(entry, inSecret || SECRET_SETTING.test(key), redactor)}`)
      .join(",")}}`;
  }
  if (inSecret) {
    if (typeof value === "string") return JSON.stringify(maskedSecretText(value, redactor));
    return JSON.stringify("value hidden");
  }
  if (typeof value === "string") return JSON.stringify(redactor.text(value).text);
  return redactor.text(JSON.stringify(value) ?? "").text;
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

function secretLiterals(item: OutsideItem, includeEnv = true): Set<string> {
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
  if (includeEnv) for (const value of Object.values(item.env)) add(value);
  for (const value of Object.values(item.headers)) add(value);
  if (item.run.type === "http") {
    for (const value of urlSecretValues(item.run.url)) literals.add(value);
  }
  walk(item.settings, false);
  return literals;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hideRegistered(text: string): string {
  const scrubbed = scrubSecretValuesOnlyWithFlag(text);
  return scrubbed.matchedSecretValue ? scrubbed.out.split(REDACTED_VALUE).join(MARK) : text;
}

function shownDefinedIn(value: string): string {
  const scrubbed = scrubSecretValuesOnlyWithFlag(value);
  const text = scrubbed.matchedSecretValue ? scrubbed.out.split(REDACTED_VALUE).join("value hidden") : value;
  return plainLine(text);
}

function makeRedactor(item: OutsideItem, includeEnv = true): Redactor {
  const literals = [...secretLiterals(item, includeEnv)];
  const short = new Set(literals.filter((literal) => [...literal].length < 4));
  const longForms = new Set<string>();
  for (const literal of literals) {
    if ([...literal].length < 4) continue;
    for (const form of encodeForms(literal)) longForms.add(form);
  }
  const pattern = [...longForms].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|");
  const long = pattern.length > 0 ? new RegExp(pattern, "g") : null;
  const shortValues = [...short];
  const finish = (replaced: string, hit: boolean): Shown => {
    const marked = replaced.includes(MARK);
    const shown = replaced.replace(ADDRESS_LOGIN, "$1…@");
    return { text: shown.split(MARK).join("value hidden"), hidden: hit || marked };
  };
  const replaceLong = (value: string): { text: string; hit: boolean } => {
    if (!long) return { text: value, hit: false };
    let hit = false;
    const text = value.replace(long, () => {
      hit = true;
      return MARK;
    });
    return { text, hit };
  };
  const text = (value: string): Shown => {
    const cleaned = hideRegistered(value);
    const replaced = replaceLong(cleaned);
    return finish(replaced.text, cleaned !== value || replaced.hit);
  };
  const arg = (value: string): Shown => {
    const cleaned = hideRegistered(value);
    let out = cleaned;
    let hit = cleaned !== value;
    if (short.has(out)) {
      out = MARK;
      hit = true;
    } else {
      for (const secret of shortValues) {
        const at = new RegExp(`(^|[=&;,])${escapeRegExp(secret)}(?=$|[&;,\\s])`, "g");
        out = out.replace(at, (_match: string, before: string) => {
          hit = true;
          return `${before}${MARK}`;
        });
      }
    }
    const replaced = replaceLong(out);
    return finish(replaced.text, hit || replaced.hit);
  };
  return { text, arg };
}

function redactProblem(text: string, redactor: Redactor): string {
  const projectTail = text.endsWith(PROJECT_TAIL) ? PROJECT_TAIL : "";
  const body = projectTail ? text.slice(0, -PROJECT_TAIL.length) : text;
  if (FIXED_PROBLEMS.has(body)) return `${body}${projectTail}`;
  for (const tail of PROBLEM_TAILS) {
    if (body.endsWith(tail)) return `${redactor.text(body.slice(0, -tail.length)).text}${tail}${projectTail}`;
  }
  return `${redactor.text(body).text}${projectTail}`;
}

function warningLine(warning: string, redactor: Redactor, hiddenVariables: ReadonlySet<string>): string {
  const named = NAMED_PATH_WARNING.exec(warning);
  if (named) {
    const who = redactor.text(named[2]!).text;
    const label = named[3]!;
    const hidden =
      named[1] === "variable"
        ? hiddenVariables.has(named[2]!)
        : redactor.text(label).hidden;
    if (hidden) return `Warning: ${named[1]!} ${who} names a path hidden here, which can change without a new question; list it under code to have it checked`;
    return `Warning: ${named[1]!} ${who} names ${label}, which can change without a new question; list it under code to have it checked`;
  }
  const tail = warning.endsWith(WARNING_TAIL) ? WARNING_TAIL : "";
  const body = tail ? warning.slice(0, -WARNING_TAIL.length) : warning;
  return `Warning: ${redactProblem(body, redactor)}${tail}`;
}

function maskedQueryValue(value: string, redactor: Redactor): Shown {
  if (!value.includes("${")) return { text: "value hidden", hidden: redactor.text(value).hidden };
  let hidden = false;
  const text = value
    .split(REFERENCE_PART)
    .map((part, index) => {
      if (index % 2 === 1) {
        const shown = redactor.text(part);
        if (shown.hidden) hidden = true;
        return shown.text;
      }
      if (part.length > 0) {
        if (redactor.text(part).hidden) hidden = true;
        return "value hidden";
      }
      return "";
    })
    .join("");
  return { text, hidden };
}

function addressLine(raw: string, redactor: Redactor): Shown {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return redactor.text(raw);
  }
  let hidden = false;
  const keep = (value: string): string => {
    const shown = redactor.text(value);
    if (shown.hidden) hidden = true;
    return shown.text;
  };
  const protocol = keep(url.protocol);
  const credentials = url.username || url.password ? "…@" : "";
  const host = keep(url.host);
  const pathname = keep(url.pathname);
  const shownQuery = url.search.length > 1
    ? "?" + url.search.slice(1).split("&").map((part) => {
        if (part.length === 0) return "";
        const eq = part.indexOf("=");
        if (eq < 0) {
          const value = maskedQueryValue(part, redactor);
          if (value.hidden) hidden = true;
          return value.text;
        }
        const key = keep(part.slice(0, eq));
        const value = maskedQueryValue(part.slice(eq + 1), redactor);
        if (value.hidden) hidden = true;
        return `${key}=${value.text}`;
      }).join("&")
    : "";
  let shownHash = "";
  if (url.hash.length > 1) {
    const value = maskedQueryValue(url.hash.slice(1), redactor);
    if (value.hidden) hidden = true;
    shownHash = `#${value.text}`;
  }
  return { text: `${protocol}//${credentials}${host}${pathname}${shownQuery}${shownHash}`, hidden };
}

function hookLines(item: OutsideItem, redactor: Redactor): CardLine[] {
  if (item.kind !== "hook") return [];
  const settings = item.settings;
  const lines: CardLine[] = [];
  const rawJob = settings["job"];
  const job = typeof rawJob === "string" ? rawJob : undefined;
  if (rawJob !== undefined) {
    const shown = job !== undefined ? redactor.text(job) : redactor.text(settingJSON(rawJob, false, redactor));
    lines.push({ text: `Job: ${shown.text}`, hidden: shown.hidden });
  }
  const rawOn = settings["on"];
  const on = Array.isArray(rawOn) ? rawOn.filter((entry): entry is string => typeof entry === "string") : null;
  let when: string | undefined;
  if (job === "notify") when = (on && on.length > 0 ? on : ["settled", "failed", "question"]).join(", ");
  else if (job === "janitor") when = (on && on.length > 0 ? on : ["edit"]).join(", ");
  else if (job === "bodyguard") when = "before a tool call";
  else if (job === "auto-approve") when = "before Koichi asks you about a tool call";
  if (when !== undefined) {
    const shown = redactor.text(when);
    lines.push({ text: `When it runs: ${shown.text}`, hidden: shown.hidden });
  }
  if (job === "bodyguard" || job === "auto-approve") {
    const rawTools = settings["tools"];
    let tools = "every tool";
    if (Array.isArray(rawTools)) tools = rawTools.length > 0 ? rawTools.map((entry) => (typeof entry === "string" ? entry : settingJSON(entry, false, redactor))).join(", ") : "no tools";
    else if (rawTools !== undefined) tools = settingJSON(rawTools, false, redactor);
    const shown = redactor.text(tools);
    lines.push({ text: `Tools: ${shown.text}`, hidden: shown.hidden });
  }
  if (job === "auto-approve") {
    lines.push({ text: "Time limit: the sandbox's own limit", hidden: false });
  } else if (job === "notify" || job === "bodyguard" || job === "janitor") {
    const rawTimeout = settings["timeoutSeconds"];
    const seconds = typeof rawTimeout === "number" && Number.isFinite(rawTimeout) ? rawTimeout : HOOK_DEFAULT_SECONDS[job]!;
    lines.push({ text: `Time limit: ${seconds} ${seconds === 1 ? "second" : "seconds"}`, hidden: false });
  }
  return lines;
}

function whatRuns(item: OutsideItem, seen: Inspected | null, redactor: Redactor): CardLine[] {
  if (item.run.type === "script") {
    const path = redactor.text(item.run.path);
    const lines: CardLine[] = [{ text: `Script: ${path.text}`, hidden: path.hidden }];
    if (seen?.scriptText) {
      const all = seen.scriptText.split(/\r\n|\n|\r/);
      if (all.length > 1 && all[all.length - 1] === "") all.pop();
      for (const [index, line] of all.slice(0, SCRIPT_PREVIEW_LINES).entries()) {
        const shown = redactor.text(line);
        lines.push({ text: `Script line ${index + 1}: ${shown.text}`, hidden: shown.hidden });
      }
      if (all.length > SCRIPT_PREVIEW_LINES) {
        const more = redactor.text(`Script has ${all.length} lines; read it all in ${item.run.path}`);
        lines.push({ text: more.text, hidden: more.hidden });
      }
    }
    return lines;
  }
  if (item.run.type === "http") {
    const lines: CardLine[] = [];
    try {
      const hostName = new URL(item.run.url).host;
      if (hostName) {
        const host = redactor.text(hostName);
        lines.push({ text: `Host: ${host.text}`, hidden: host.hidden });
      }
    } catch {}
    const address = addressLine(item.run.url, redactor);
    lines.push({ text: `Address: ${address.text}`, hidden: address.hidden });
    return lines;
  }
  if (item.run.type === "folder") {
    const folder = redactor.text(item.run.path);
    return [{ text: `Folder: ${folder.text}`, hidden: folder.hidden }];
  }
  const commandParts = [redactor.text(item.run.command), ...item.run.args.map((arg) => redactor.arg(arg))];
  const lines: CardLine[] = [
    { text: `Command: ${commandParts.map((part) => word(part.text)).join(" ")}`, hidden: commandParts.some((part) => part.hidden) },
  ];
  if (seen?.start) {
    const startParts = [redactor.text(seen.start.file), ...seen.start.args.map((arg) => redactor.arg(arg))];
    lines.push({ text: `Starts: ${startParts.map((part) => word(part.text)).join(" ")}`, hidden: startParts.some((part) => part.hidden) });
  }
  return lines;
}

function pinLine(pin: string, redactor: Redactor): Shown {
  if (pin.startsWith("package ")) {
    const shown = redactor.text(pin.slice("package ".length));
    return { text: `package ${shown.text}`, hidden: shown.hidden };
  }
  const match = /^file (.*) ([0-9a-f]+)$/.exec(pin);
  if (match) {
    const label = redactor.text(match[1]!);
    const hash = redactor.text(match[2]!);
    return { text: `file ${label.text} ${hash.text}`, hidden: label.hidden || hash.hidden };
  }
  return redactor.text(pin);
}

function changedPart(part: string, redactor: Redactor, labelHidden: (label: string) => boolean): string {
  const cut = part.lastIndexOf(" ");
  if (cut < 0) return redactor.text(part).text;
  const name = part.slice(0, cut);
  const verb = part.slice(cut + 1);
  if (name === "command" || name === "address") return `${name} ${verb}`;
  if (name.startsWith("not covered ")) {
    const label = name.slice("not covered ".length);
    return labelHidden(label) ? `not covered a path hidden here ${verb}` : `${name} ${verb}`;
  }
  for (const prefix of PART_PREFIXES) {
    if (name.startsWith(prefix)) return `${prefix}${redactor.text(name.slice(prefix.length)).text} ${verb}`;
  }
  return `${redactor.text(name).text} ${verb}`;
}

/** The list exceeded its fixed total, so this item's card was not shown in full and cannot be approved. */
export function listTooLongCard(item: OutsideItem): ItemCard {
  const redactor = makeRedactor(item);
  return {
    state: "broken",
    lines: [
      `${item.kind} ${plainLine(redactor.text(item.name).text)}`,
      "This item cannot be approved: the list is too long to list this card in full. Remove some items or shorten their values, then look again.",
    ],
  };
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
  const valueRedactor = makeRedactor(item, false);
  const hiddenVariables = new Set<string>();
  for (const [name, value] of Object.entries(item.env)) {
    if (SECRET_SETTING.test(name) || valueRedactor.text(value).hidden) hiddenVariables.add(name);
  }
  const hiddenLabels = new Set<string>();
  for (const warning of seen?.warnings ?? []) {
    const named = NAMED_PATH_WARNING.exec(warning);
    if (!named) continue;
    const hidden = named[1] === "variable" ? hiddenVariables.has(named[2]!) : redactor.text(named[3]!).hidden;
    if (hidden) hiddenLabels.add(named[3]!);
  }
  const labelHidden = (label: string): boolean => {
    if (hiddenLabels.has(label) || valueRedactor.text(label).hidden) return true;
    for (const [name, value] of Object.entries(item.env)) {
      if (hiddenVariables.has(name) && (value.includes(label) || value.replaceAll("\\", "/").includes(label))) return true;
    }
    return false;
  };
  const nowOwner = item.layer === "user" ? "user" : "project";
  const last =
    item.kind === "language-server"
      ? seen
        ? (approvals
            .list()
            .filter((a) => a.kind === item.kind && a.name === item.name && a.parts["root"] === seen.parts["root"])
            .at(-1) ?? null)
        : null
      : approvals.latest(item.kind, item.name, item.kind === "hook" ? nowOwner : undefined);
  const state: ItemState = !seen ? "broken" : approvals.isApproved(item.kind, item.name, seen.hash) ? "approved" : last ? "changed" : "new";
  const definedIn = shownDefinedIn(item.definedIn);
  const hiddenWarning = plainLine(
    `Warning: part of this is hidden because it repeats a value from the item's variables, headers or settings; read it in ${definedIn} before you say yes`,
  );
  const settings = Object.entries(item.settings)
    .filter(([name]) => !(item.kind === "hook" && HOOK_SUMMARY_KEYS.has(name)))
    .map(([name, value]) => {
      return `Setting: ${redactor.text(name).text} = ${settingJSON(value, SECRET_SETTING.test(name), redactor)}`;
    });
  const fromProject = item.settings["fromProject"] === true;
  const lines = [
    `${item.kind} ${redactor.text(item.name).text}`,
    `Defined in: ${fromProject ? "node_modules/typescript" : definedIn} (${fromProject || item.layer !== "user" ? "this project" : "your own settings"})`,
  ];
  if (item.kind === "language-server") {
    const program = typeof item.settings["program"] === "string" ? item.settings["program"] : "";
    const root = typeof item.settings["root"] === "string" ? item.settings["root"] : "";
    const rawArgs = Array.isArray(item.settings["arguments"]) ? item.settings["arguments"].filter((a): a is string => typeof a === "string") : [];
    if (program) lines.push(`Program: ${redactor.text(program).text}`);
    if (rawArgs.length > 0) lines.push(`Arguments: ${rawArgs.map((arg) => word(redactor.arg(arg).text)).join(" ")}`);
    if (root) lines.push(`Project folder: ${redactor.text(root).text}`);
    if (fromProject) lines.push("This program comes from the project, not from your own install. Koichi asks again if it changes.");
    if (seen && last && state === "changed") {
      const changed = changedParts(last.parts, seen.parts).map((part) => changedPart(part, redactor, labelHidden));
      lines.push(`Changed since your last yes: ${changed.join(", ") || "who defines it"}`);
    }
    if (problem) lines.push(`Cannot start: ${redactProblem(problem, redactor)}`);
    lines.push("It may run this project's build scripts and use the network on its own.");
    const rendered = lines.map(plainLine);
    return {
      state,
      ...(seen ? { hash: seen.hash } : {}),
      ...(seen && fromProject && seen.parts["program file"] !== undefined ? { programDigest: seen.parts["program file"] } : {}),
      lines: rendered,
    };
  }
  for (const line of [...hookLines(item, redactor), ...whatRuns(item, seen, redactor)]) {
    lines.push(line.text);
    if (line.hidden) lines.push(hiddenWarning);
  }
  if (Object.keys(item.env).length > 0) lines.push(`Variables: ${maskedNames(item.env, redactor)}`);
  if (Object.keys(item.headers).length > 0) lines.push(`Headers: ${maskedNames(item.headers, redactor)}`);
  lines.push(...settings);
  for (const pin of seen?.pins ?? []) {
    const shown = pinLine(pin, redactor);
    lines.push(`Fixed to: ${shown.text}`);
    if (shown.hidden) lines.push(hiddenWarning);
  }
  for (const warning of seen?.warnings ?? []) lines.push(warningLine(warning, redactor, hiddenVariables));
  if (seen?.dataFiles?.length) {
    const shown = seen.dataFiles.map((label) => redactor.text(label));
    lines.push(`Data files that may change without asking again: ${shown.map((s) => s.text).join(", ")}`);
    if (shown.some((s) => s.hidden)) lines.push(hiddenWarning);
  }
  if (seen && last && state === "changed") {
    const changed = changedParts(last.parts, seen.parts).map((part) => changedPart(part, redactor, labelHidden));
    if (last.owner && last.owner !== nowOwner) changed.push("who defines it");
    lines.push(`Changed since your last yes: ${changed.join(", ") || "who defines it"}`);
  }
  if (problem) lines.push(`Cannot start: ${redactProblem(problem, redactor)}`);
  const httpLast = "Koichi sends it what the model gives to its tools, and cannot check the code that runs there.";
  lines.push(item.run.type === "http" ? httpLast : "It runs with your full rights.");
  const rendered = lines.map(plainLine);
  if (Buffer.byteLength(rendered.join("\n"), "utf8") > MAX_CARD_BYTES) {
    return {
      state: "broken",
      tooLarge: true,
      lines: [
        `${item.kind} ${plainLine(redactor.text(item.name).text)}`,
        "This item cannot be approved: its card is too large to show in full. Remove or shorten its large values, or split it into smaller items.",
      ],
    };
  }
  return { state, ...(seen ? { hash: seen.hash } : {}), lines: rendered };
}
