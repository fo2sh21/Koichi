import { parseSingleFlag, withoutFlags } from "../core/cli-flags.ts";
import type { DaemonClient } from "../client/types.ts";
import { plainLine } from "../outside/card.ts";
import type {
  SkillEntryWire,
  SkillPairWire,
  SkillsListResult,
} from "../protocol/skills.ts";
import { escapeSkillText } from "../skills/list.ts";
import { connectDaemon } from "./daemon-connect.ts";
import { EXIT_CODES } from "./exec/exec.ts";
import { ttyConfirm } from "./land.ts";
import { KOICHI_VERSION } from "./version.ts";

export interface SkillsIO {
  stdout(data: string): void;
  stderr(data: string): void;
  /** Must be answered by a person at a terminal; false when there is none. */
  confirm(question: string): Promise<boolean>;
}

const PROCESS_IO: SkillsIO = {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
  confirm: ttyConfirm,
};

const USAGE =
  "usage: cli.ts skills <list [--json] [--unused] | show <name> | use <name> automatic|manual|off | pin <name> | unpin <name> | accept <name> | pick <winner> <over> | test <name> [--case id] [--json] [--yes]> [--project-root dir] [--state-dir dir]";
const USE_VALUES = new Set(["automatic", "manual", "off"]);

function shown(text: string): string {
  return plainLine(escapeSkillText(text));
}

function printed<T>(value: T): T {
  if (typeof value === "string") return shown(value) as T;
  if (Array.isArray(value)) return value.map((item) => printed(item)) as T;
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = printed(item);
    return out as T;
  }
  return value;
}

function quoted(text: string): string {
  return `"${shown(text).replaceAll('"', '\\"')}"`;
}

function pairLine(entry: SkillEntryWire, pair: SkillPairWire): string {
  return `  same job as ${shown(pair.other)}: ${shown(pair.why)}; run: koichi skills pick ${shown(entry.name)} over ${shown(pair.other)}`;
}

function entryBlock(entry: SkillEntryWire): string {
  const name = shown(entry.name);
  const lines = [`[${entry.status}] ${name} (${entry.layer})`];
  if (entry.omitted === true) {
    lines.push("  details omitted because the list is too long; use koichi skills show " + name);
    return lines.join("\n");
  }
  lines.push(`  from: ${shown(entry.dir)}`);
  if (entry.description.length > 0) lines.push(`  description: ${shown(entry.description)}`);
  lines.push(`  status: ${entry.status}${entry.reason !== undefined ? ` - ${shown(entry.reason)}` : ""}`);
  lines.push(`  setting: ${entry.setting}, ${entry.pinned ? "pinned" : "not pinned"}${entry.accepted ? ", accepted" : ""}`);
  lines.push(`  opens: ${entry.opens}, last opened: ${entry.lastOpened !== null ? shown(entry.lastOpened) : "never"}`);
  lines.push(`  tokens: list line ${entry.tokens.list}, body ${entry.tokens.body}`);
  const tools = entry.allowedTools.length > 0 ? entry.allowedTools.map(shown).join(", ") : "none";
  lines.push(`  allowed-tools: ${tools} (${shown(entry.allowedToolsNote)})`);
  if (entry.check === null) {
    lines.push("  check: not checked yet");
  } else {
    const who = entry.check.model.length > 0 ? ` (by ${shown(entry.check.model)})` : " (no usable answer)";
    lines.push(`  check: ${entry.check.outcome}${who}`);
    for (const finding of entry.check.findings) {
      lines.push(`    finding ${shown(finding.kind)}: ${quoted(finding.quote)}`);
    }
  }
  for (const pair of entry.pairs) lines.push(pairLine(entry, pair));
  for (const warning of entry.warnings) lines.push(`  warning: ${shown(warning)}`);
  return lines.join("\n");
}

function filterUnused(res: SkillsListResult): SkillsListResult {
  const skills = res.skills.filter((entry) => entry.opens === 0);
  const names = new Set(skills.map((entry) => entry.name));
  return { ...res, skills, pairs: res.pairs.filter((pair) => names.has(pair.a) && names.has(pair.b)) };
}

function printWarnings(res: SkillsListResult, io: SkillsIO): void {
  for (const warning of res.warnings) io.stderr(`warning: ${shown(warning)}\n`);
}

async function fetchList(client: DaemonClient, projectRoot: string, sessionId?: string): Promise<SkillsListResult> {
  const raw = await client.request<SkillsListResult>("skills.list", {
    projectRoot,
    ...(sessionId !== undefined ? { sessionId } : {}),
  });
  return printed(raw);
}

async function list(client: DaemonClient, projectRoot: string, opts: { json: boolean; unused: boolean; sessionId?: string }, io: SkillsIO): Promise<void> {
  const all = await fetchList(client, projectRoot, opts.sessionId);
  const res = opts.unused ? filterUnused(all) : all;
  if (opts.json) {
    io.stdout(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }
  const blocks = res.skills.map(entryBlock);
  if (res.pairs.length > 0) {
    const lines = res.pairs.map((pair) => `  ${shown(pair.a)} and ${shown(pair.b)}: ${shown(pair.why)}`);
    blocks.push(`same-job pairs to pick:\n${lines.join("\n")}`);
  }
  const empty = opts.unused ? "no unused skills are set up here" : "no skills are set up here";
  io.stdout(`${blocks.length > 0 ? blocks.join("\n\n") : empty}\n`);
  printWarnings(all, io);
}

async function findEntry(client: DaemonClient, projectRoot: string, name: string): Promise<{ res: SkillsListResult; entry: SkillEntryWire }> {
  const res = await fetchList(client, projectRoot);
  const entry = res.skills.find((item) => item.name === name);
  if (!entry) {
    const untrusted = res.warnings.some((warning) => warning.includes("not trusted"));
    const hint = untrusted ? "; project skills are not trusted, run koichi trust" : "";
    throw new Error(`no skill named ${shown(name)} is set up here${hint}`);
  }
  return { res, entry };
}

async function show(client: DaemonClient, projectRoot: string, name: string, io: SkillsIO): Promise<void> {
  const { entry } = await findEntry(client, projectRoot, name);
  io.stdout(`${entryBlock(entry)}\n`);
}

async function setUse(client: DaemonClient, projectRoot: string, name: string, use: string, io: SkillsIO): Promise<void> {
  const { entry } = await findEntry(client, projectRoot, name);
  const result = await client.request<{ setting: string }>("skills.set", { projectRoot, name: entry.name, layer: entry.layer, use });
  io.stdout(`${shown(entry.name)} is now ${shown(result.setting)}\n`);
}

async function setPinned(client: DaemonClient, projectRoot: string, name: string, pinned: boolean, io: SkillsIO): Promise<void> {
  const { entry } = await findEntry(client, projectRoot, name);
  await client.request("skills.set", { projectRoot, name: entry.name, layer: entry.layer, pinned });
  io.stdout(`${pinned ? "pinned" : "unpinned"} ${shown(entry.name)}\n`);
}

async function accept(client: DaemonClient, projectRoot: string, name: string, io: SkillsIO): Promise<void> {
  const { entry } = await findEntry(client, projectRoot, name);
  const label = shown(entry.name);
  if (entry.accepted) {
    io.stdout("already accepted\n");
    return;
  }
  if (entry.check === null) throw new Error(`skill ${label} has not been checked yet, so it cannot be accepted`);
  if (entry.check.outcome === "clean") throw new Error(`skill ${label} passed its check and does not need accepting`);
  if (entry.check.outcome === "unchecked") {
    io.stdout(`the check of ${label} gave no usable answer; accept it only if you trust the skill.\n`);
  } else {
    const model = entry.check.model.length > 0 ? ` by ${shown(entry.check.model)}` : "";
    io.stdout(`skill ${label} was flagged${model}:\n`);
    for (const finding of entry.check.findings) {
      io.stdout(`  ${shown(finding.kind)}: ${quoted(finding.quote)}\n`);
    }
  }
  if (!(await io.confirm(`Accept skill ${label}?`))) {
    throw new Error("not accepted; a person must answer y at a terminal");
  }
  await client.request("skills.accept", { projectRoot, name: entry.name, hash: entry.hash });
  io.stdout(`accepted ${label}\n`);
}

async function pick(client: DaemonClient, projectRoot: string, winnerName: string, loserName: string, io: SkillsIO): Promise<void> {
  const res = await fetchList(client, projectRoot);
  const winner = res.skills.find((item) => item.name === winnerName);
  const loser = res.skills.find((item) => item.name === loserName);
  if (!winner) throw new Error(`no skill named ${shown(winnerName)} is set up here`);
  if (!loser) throw new Error(`no skill named ${shown(loserName)} is set up here`);
  await client.request("skills.pick", {
    projectRoot,
    winner: { name: winner.name, layer: winner.layer, hash: winner.hash },
    loser: { name: loser.name, layer: loser.layer, hash: loser.hash },
  });
  io.stdout(`picked ${shown(winner.name)} over ${shown(loser.name)}\n`);
}

export async function runSkillsCommand(
  argv: string[],
  opts: { stateDir?: string; projectRoot: string; io?: SkillsIO },
): Promise<{ exitCode: number; output: unknown }> {
  const io = opts.io ?? PROCESS_IO;
  const failed = { exitCode: EXIT_CODES.ERROR, output: undefined };
  const stateFlag = parseSingleFlag(argv, "--state-dir");
  if (!stateFlag.ok) {
    io.stderr(`error: ${shown(stateFlag.message)}\n`);
    return failed;
  }
  const rootFlag = parseSingleFlag(argv, "--project-root");
  if (!rootFlag.ok) {
    io.stderr(`error: ${shown(rootFlag.message)}\n`);
    return failed;
  }
  const sessionFlag = parseSingleFlag(argv, "--session-id");
  if (!sessionFlag.ok) {
    io.stderr(`error: ${shown(sessionFlag.message)}\n`);
    return failed;
  }
  const words = withoutFlags(argv, ["--state-dir", "--project-root", "--session-id"]).filter((a) => !a.startsWith("--"));
  const [sub, one, two] = words;
  const valid =
    sub === "list" ||
    ((sub === "show" || sub === "accept" || sub === "pin" || sub === "unpin") && one !== undefined) ||
    (sub === "use" && one !== undefined && two !== undefined && USE_VALUES.has(two)) ||
    (sub === "pick" && one !== undefined && two !== undefined);
  if (!valid) {
    io.stderr(`error: ${USAGE}\n`);
    return failed;
  }
  let client: DaemonClient | null = null;
  try {
    client = await connectDaemon(opts.stateDir, false, undefined, () => {}, { name: "koichi-skills", version: KOICHI_VERSION, kind: "human" });
    if (sub === "list") {
      await list(client, opts.projectRoot, { json: argv.includes("--json"), unused: argv.includes("--unused"), ...(sessionFlag.value ? { sessionId: sessionFlag.value } : {}) }, io);
    } else if (sub === "show") await show(client, opts.projectRoot, one!, io);
    else if (sub === "use") await setUse(client, opts.projectRoot, one!, two!, io);
    else if (sub === "pin") await setPinned(client, opts.projectRoot, one!, true, io);
    else if (sub === "unpin") await setPinned(client, opts.projectRoot, one!, false, io);
    else if (sub === "accept") await accept(client, opts.projectRoot, one!, io);
    else await pick(client, opts.projectRoot, one!, two!, io);
    return { exitCode: EXIT_CODES.SUCCESS, output: undefined };
  } catch (e) {
    io.stderr(`error: ${shown(e instanceof Error ? e.message : String(e))}\n`);
    return failed;
  } finally {
    await client?.close().catch(() => undefined);
  }
}
