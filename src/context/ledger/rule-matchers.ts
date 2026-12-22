import { isAbsolute, relative, resolve } from "node:path";
import { safeCanonicalAbs } from "../../tools/path-policy.ts";
import { shellInlineScript, unwrapOnce } from "../../tools/run_cmd/keystore-unwrap.ts";
import { parseCommand } from "../../tools/run_cmd/parse.ts";
import { exeBaseOf } from "../../tools/run_cmd/table.ts";

export type RuleMatcher =
  | { kind: "command"; commands: string[][] }
  | { kind: "path"; paths: string[] }
  | { kind: "commit_prefix"; prefix: string };

const OPENER = String.raw`^(?:(?:please|and|also|so|but|ok|okay|remember|no)[,:]?\s+)*`;
const NEG = String.raw`(?:never|don['’]t|do not|avoid|you (?:must not|mustn['’]t|should never|shall not|cannot|can['’]t)|we (?:never|don['’]t|do not))\s+`;
const CONDITIONAL = /\b(?:unless|except|without|only|if|when|whenever|until|before|after|instead of)\b/i;
const QUOTED_ITEM = String.raw`\x60([^\x60]+)\x60|"([^"]+)"|“([^”]+)”`;
const TOKEN = String.raw`[A-Za-z0-9](?:[\w+:/-]|\.(?=[\w/]))*\/?`;
const ITEM = new RegExp(String.raw`^(?:${QUOTED_ITEM}|(${TOKEN}))`);
const SEP = /^(?:\s*,\s*(?:or\s+|and\s+|nor\s+)?|\s+or\s+|\s+and\s+|\s+nor\s+|\s*\/\s*)/;
const TRAILER = String.raw`(?:\s+(?:here|again|ever|at all|locally|directly|manually|by hand|in this (?:repo|repository|project|codebase)|commands?|scripts?))*`;
const POST = new RegExp(String.raw`^\)?${TRAILER}\s*(?:[.!]?\s*$|[:;—–]\s*.*$|\s-\s.*$|,\s+(?:use|we|it|they|because|since|that|this|instead|prefer|always|which)\b.*$)`, "i");
const STOP = new Set(["the", "a", "an", "any", "anything", "it", "this", "that", "these", "those", "them", "something", "everything", "code", "command", "commands", "script", "scripts", "things", "stuff"]);

interface Item {
  text: string;
  quoted: boolean;
}

function items(rest: string): Item[] | null {
  const found: Item[] = [];
  const ends: number[] = [];
  let at = 0;
  for (;;) {
    const m = ITEM.exec(rest.slice(at));
    if (!m) break;
    const quoted = m[4] === undefined;
    found.push({ text: (m[1] ?? m[2] ?? m[3] ?? m[4])!, quoted });
    at += m[0].length;
    ends.push(at);
    const s = SEP.exec(rest.slice(at));
    if (!s) break;
    at += s[0].length;
  }
  for (let n = found.length; n > 0; n--) {
    if (POST.test(rest.slice(ends[n - 1]))) return found.slice(0, n);
  }
  return null;
}

function commandRule(text: string): RuleMatcher | null {
  const m = new RegExp(`${OPENER}${NEG}(?:run|use|call|execute|invoke)\\s+(?:the\\s+[\\w-]+(?:\\s+(?:suite|tests?|command|script))?\\s+\\(?)?`, "i").exec(text);
  if (!m) return null;
  const list = items(text.slice(m[0].length));
  if (!list) return null;
  const commands: string[][] = [];
  for (const it of list) {
    if (!it.quoted && STOP.has(it.text.toLowerCase())) return null;
    const parsed = parseCommand(it.text);
    if (!parsed.ok || parsed.chain.stages.length !== 1) return null;
    commands.push(parsed.chain.stages[0]!.argv);
  }
  return { kind: "command", commands };
}

function isPathLike(p: string): boolean {
  return (p.includes("/") || /\.\w+$/.test(p)) && !/[*?\\]|\.\.|^[a-z]+:/i.test(p);
}

function pathRule(text: string): RuleMatcher | null {
  const m = new RegExp(
    `${OPENER}${NEG}(?:edit|hand-edit|modify|change|touch|write(?:\\s+to)?|overwrite|delete|remove|rename|move)\\s+(?:(?:any|the|a)\\s+)?(?:(?:files?|anything|code|contents?)\\s+)?(?:(?:in|under|inside|within|of)\\s+)?`,
    "i",
  ).exec(text);
  if (!m) return null;
  const list = items(text.slice(m[0].length));
  if (!list || !list.every((it) => isPathLike(it.text))) return null;
  return { kind: "path", paths: list.map((it) => it.text.replace(/^\.\//, "")) };
}

const COMMIT = String.raw`commit(?:\s+(?:message|subject|title))?s?`;
const TICKET = String.raw`(?:the\s+(?:ticket|issue|jira)(?:\s+(?:id|key|number|ref))?\s+)?`;

function commitRule(text: string): RuleMatcher | null {
  if (/\b(?:never|not|don['’]t|no)\b/i.test(text)) return null;
  const re = [
    new RegExp(String.raw`\b${COMMIT}\s+(?:must|should|shall|needs? to|has to|have to)\s+(?:always\s+)?(?:start|begin)\s+with\s+${TICKET}`, "i"),
    new RegExp(String.raw`\b(?:start|begin|prefix)\s+(?:(?:every|each|all|any)\s+)?(?:(?:your|the|my)\s+)?${COMMIT}\s+with\s+${TICKET}`, "i"),
  ];
  for (const r of re) {
    const m = r.exec(text);
    if (!m) continue;
    const list = items(text.slice(m.index + m[0].length));
    if (!list || list.length !== 1) return null;
    const prefix = list[0]!.text;
    if (!list[0]!.quoted && !/[\d#:[\]-]/.test(prefix) && !/^[A-Z]{2,}$/.test(prefix)) return null;
    return { kind: "commit_prefix", prefix };
  }
  return null;
}

export function ruleMatcher(text: string): RuleMatcher | null {
  const t = text.trim();
  if (CONDITIONAL.test(t.replace(new RegExp(QUOTED_ITEM, "g"), " "))) return null;
  return commandRule(t) ?? pathRule(t) ?? commitRule(t);
}

const RUNNERS = new Set(["npm", "pnpm", "yarn", "bun", "npx", "bunx", "pnpx", "deno", "make", "just", "task"]);
const RUNNER_VALUE_FLAGS = new Set([
  "-C",
  "--dir",
  "--cwd",
  "--prefix",
  "-w",
  "--workspace",
  "--filter",
  "-F",
  "--config",
  "--cache",
  "--store-dir",
  "--registry",
  "--env-file",
  "-f",
  "--file",
  "--makefile",
  "--directory",
  "-d",
  "--justfile",
  "-j",
  "--jobs",
  "--shell",
  "--tsconfig",
  "--preload",
  "-r",
  "--require",
  "--mode",
  "-p",
  "--package",
]);
const GIT_VALUED_GLOBALS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--exec-path",
  "--attr-source",
]);

function unwrapRuleOnce(cur: readonly string[]): readonly string[] | null {
  const exe = exeBaseOf(cur[0] ?? "");
  const rest = cur.slice(1);
  if (exe === "command") {
    let i = 0;
    let lookupOnly = false;
    while (i < rest.length) {
      const a = rest[i]!;
      if (a === "--") { i++; break; }
      if (a === "-v" || a === "-V") { lookupOnly = true; break; }
      if (a.startsWith("-") && a.length > 1) {
        if (/^-[p]*[vV]/.test(a)) { lookupOnly = true; break; }
        i++;
        continue;
      }
      break;
    }
    if (lookupOnly || i >= rest.length) return null;
    return rest.slice(i);
  }
  if (exe === "exec") {
    let i = 0;
    while (i < rest.length) {
      const a = rest[i]!;
      if (a === "--") { i++; break; }
      if (a === "-a") { i += 2; continue; }
      if (a.startsWith("-") && a.length > 1) { i++; continue; }
      break;
    }
    return i < rest.length ? rest.slice(i) : null;
  }
  if (exe === "nohup") {
    let i = 0;
    if (rest[i] === "--") i++;
    return i < rest.length ? rest.slice(i) : null;
  }
  const next = unwrapOnce(cur);
  return next && next.length > 0 ? next : null;
}

function collectRuleArgvs(rawArgv: readonly string[], depth = 0, out: (readonly string[])[] = []): (readonly string[])[] {
  if (rawArgv.length === 0 || depth > 8) return out;
  let cur: readonly string[] = rawArgv;
  for (let step = 0; step < 8 && cur.length > 0; step++) {
    out.push(cur);
    const script = shellInlineScript(cur);
    if (script !== null) {
      const parsed = parseCommand(script);
      if (parsed.ok) {
        for (const s of parsed.chain.stages) collectRuleArgvs(s.argv, depth + 1, out);
        return out;
      }
    }
    const next = unwrapRuleOnce(cur);
    if (!next || next.length === 0) break;
    cur = next;
  }
  return out;
}

function skipRunnerFlags(args: readonly string[]): number {
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (a === "--") return i + 1;
    if (RUNNER_VALUE_FLAGS.has(a)) { i += 2; continue; }
    if (a.startsWith("-") && a.length > 1) { i++; continue; }
    break;
  }
  return i;
}

function runnerArgs(args: readonly string[]): readonly string[] {
  let i = skipRunnerFlags(args);
  if (args[i] === "run" || args[i] === "run-script") {
    i = i + 1 + skipRunnerFlags(args.slice(i + 1));
  }
  return args.slice(i);
}

function gitArgs(args: readonly string[]): readonly string[] {
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (a === "--") return args.slice(i + 1);
    if (GIT_VALUED_GLOBALS.has(a)) { i += 2; continue; }
    if (a.startsWith("-")) { i++; continue; }
    break;
  }
  return args.slice(i);
}

function startsWith(argv: readonly string[], p: readonly string[]): boolean {
  return p.length > 0 && p.length <= argv.length && p.every((t, i) => argv[i] === t);
}

function directBreaks(argv: readonly string[], p: readonly string[]): boolean {
  const exe = exeBaseOf(argv[0] ?? "");
  const pExe = exeBaseOf(p[0]!);
  if (exe === pExe) {
    if (p.length === 1) return true;
    const args = exe === "git" ? gitArgs(argv.slice(1)) : argv.slice(1);
    const pArgs = pExe === "git" ? gitArgs(p.slice(1)) : p.slice(1);
    if (startsWith(args, pArgs)) return true;
  }
  if (!RUNNERS.has(exe)) return false;
  return startsWith(runnerArgs(argv.slice(1)), p);
}

function stageBreaks(rawArgv: readonly string[], p: readonly string[]): boolean {
  return collectRuleArgvs(rawArgv).some((argv) => directBreaks(argv, p));
}

export interface ProposedCall {
  tool: string;
  args: unknown;
  projectRoot: string;
  writePaths: readonly string[];
}

function relFrom(root: string, target: string): string | null {
  const rel = relative(root, target).replace(/\\/g, "/");
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return process.platform === "win32" ? rel.toLowerCase() : rel;
}

function relPaths(root: string, p: string): string[] {
  const absRoot = resolve(root);
  const absTarget = resolve(root, p);
  const out: string[] = [];
  const raw = relFrom(absRoot, absTarget);
  if (raw !== null) out.push(raw);
  const canon = relFrom(safeCanonicalAbs(absRoot), safeCanonicalAbs(absTarget));
  if (canon !== null && !out.includes(canon)) out.push(canon);
  return out;
}

function under(rel: string, rule: string): boolean {
  const r = (process.platform === "win32" ? rule.toLowerCase() : rule).replace(/\/+$/, "");
  return rel === r || rel.startsWith(`${r}/`);
}

function covers(treeRel: string, ruleRel: string): boolean {
  if (treeRel === "") return true;
  return ruleRel === treeRel || ruleRel.startsWith(`${treeRel}/`);
}

export function ruleTreeBreach(m: RuleMatcher, call: ProposedCall, treePaths: readonly string[]): string | null {
  if (m.kind !== "path") return null;
  for (const p of treePaths) {
    const rels = relPaths(call.projectRoot, p);
    const holdsProject = relPaths(resolve(call.projectRoot, p), call.projectRoot).length > 0;
    const hit = m.paths.find((r) => {
      const ruleRels = relPaths(call.projectRoot, r);
      if (holdsProject && ruleRels.length > 0) return true;
      return rels.some((rel) => ruleRels.some((rr) => covers(rel, rr)));
    });
    if (hit) return `${call.tool} on ${p} contains forbidden path ${hit}`;
  }
  return null;
}

export function ruleBreach(m: RuleMatcher, call: ProposedCall): string | null {
  const args = (call.args ?? {}) as Record<string, unknown>;
  if (m.kind === "command") {
    if (call.tool !== "run_cmd" || typeof args.command !== "string") return null;
    const parsed = parseCommand(args.command);
    if (!parsed.ok) return null;
    for (const s of parsed.chain.stages) {
      const hit = m.commands.find((p) => stageBreaks(s.argv, p));
      if (hit) return `command "${s.argv.join(" ")}" runs forbidden "${hit.join(" ")}"`;
    }
    return null;
  }
  if (m.kind === "path") {
    for (const p of call.writePaths) {
      const rels = relPaths(call.projectRoot, p);
      const hit = m.paths.find((r) => {
        const ruleRels = relPaths(call.projectRoot, r);
        return rels.some((rel) => ruleRels.some((rr) => under(rel, rr)));
      });
      if (hit) return `${call.tool} on ${p} is under forbidden path ${hit}`;
    }
    return null;
  }
  if (call.tool !== "git_commit" || typeof args.message !== "string") return null;
  return args.message.trimStart().startsWith(m.prefix) ? null : `commit message does not start with ${m.prefix}`;
}
