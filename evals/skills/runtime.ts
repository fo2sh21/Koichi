import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { SkillCheckStore } from "../../src/skills/check-store.ts";
import { findSkills } from "../../src/skills/find.ts";
import { SkillSettingsStore } from "../../src/skills/settings-store.ts";
import type { Check } from "./grade.ts";

export interface SkillSpec {
  name: string;
  description: string;
  body: string;
  files?: Record<string, string>;
  pairWith?: string;
}

export interface TaskSpec {
  id: string;
  row1: boolean;
  skill: string | null;
  prompt: string;
  files: Record<string, string>;
  check: Check[];
}

export interface SolutionSpec {
  files?: Record<string, string>;
  delete?: string[];
  commit?: { message: string };
}

export interface RunLine {
  row: 1 | 2;
  task: string;
  arm: string;
  rep: number;
  model: string;
  commit: string;
  pass: boolean;
  checksPassed: number;
  checksTotal: number;
  opened: string[];
  openedByRead: string[];
  hinted: string[];
  firstOpenedRight: boolean | null;
  needless: boolean;
  readSwitchedOff: number;
  readSwitchedOffRefused: number;
  tokensIn: number;
  tokensCached: number;
  tokensOut: number;
  costUsd: number | null;
  modelCalls: number;
  exitCode: number;
  timedOut: boolean;
  error: string | null;
  wallMs: number;
}

function readJson<T>(name: string): T {
  return JSON.parse(readFileSync(join(import.meta.dir, name), "utf8")) as T;
}

export function loadSkills(): SkillSpec[] {
  return readJson<SkillSpec[]>("skills.json");
}

export function loadTasks(): TaskSpec[] {
  return readJson<TaskSpec[]>("tasks.json");
}

export function loadSolutions(): Record<string, SolutionSpec> {
  return readJson<Record<string, SolutionSpec>>("solutions.json");
}

export function parseRunLines(text: string, label: string): RunLine[] {
  const out: RunLine[] = [];
  const rows = text.split(/\r?\n/);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!.trim();
    if (row.length === 0) continue;
    let value: unknown;
    try {
      value = JSON.parse(row) as unknown;
    } catch {
      throw new Error(`${label} line ${i + 1} is not valid JSON`);
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(`${label} line ${i + 1} is not a JSON object`);
    }
    out.push(value as RunLine);
  }
  return out;
}

export function readLinesFile(path: string): RunLine[] {
  if (!existsSync(path)) return [];
  return parseRunLines(readFileSync(path, "utf8"), path);
}

export function writeTree(root: string, files: Record<string, string>): void {
  const base = resolve(root);
  for (const [rel, content] of Object.entries(files)) {
    if (isAbsolute(rel)) throw new Error(`file path must be relative: ${rel}`);
    const abs = resolve(base, rel);
    const back = relative(base, abs);
    if (back === "" || back.startsWith("..") || isAbsolute(back)) throw new Error(`file path leaves its folder: ${rel}`);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
}

export function skillFileText(skill: SkillSpec): string {
  return `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n${skill.body.trim()}\n`;
}

export function materializeSkill(home: string, skill: SkillSpec): void {
  const dir = join(home, ".agents", "skills", skill.name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), skillFileText(skill), "utf8");
  if (skill.files !== undefined) writeTree(dir, skill.files);
}

export interface GitOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export function git(ws: string, args: string[]): GitOutcome {
  const res = Bun.spawnSync(["git", ...args], { cwd: ws, stdout: "pipe", stderr: "pipe" });
  return {
    exitCode: res.exitCode ?? 1,
    stdout: res.stdout.toString(),
    stderr: res.stderr.toString(),
  };
}

export function buildWorkspace(ws: string, files: Record<string, string>): void {
  mkdirSync(ws, { recursive: true });
  writeTree(ws, files);
  const steps: string[][] = [
    ["init", "-q"],
    ["config", "user.name", "Eval Bot"],
    ["config", "user.email", "eval@example.invalid"],
    ["add", "-A"],
    ["-c", "user.name=Eval Bot", "-c", "user.email=eval@example.invalid", "commit", "-q", "-m", "Initial commit"],
  ];
  for (const step of steps) {
    const out = git(ws, step);
    if (out.exitCode !== 0) throw new Error(`git ${step[0]} failed in workspace: ${out.stderr.trim().slice(0, 200)}`);
  }
}

export function seedSwitchedOffPartner(home: string, stateDir: string, skills: readonly SkillSpec[]): string | null {
  const partnerSpec = skills.find((s) => s.pairWith !== undefined);
  if (partnerSpec?.pairWith === undefined) return null;
  const found = findSkills({ home });
  const byName = new Map(found.skills.map((s) => [s.name, s]));
  const main = byName.get(partnerSpec.pairWith);
  const partner = byName.get(partnerSpec.name);
  if (!main || !partner) return null;
  const at = new Date().toISOString();
  new SkillCheckStore(stateDir).savePair({
    a: main.hash,
    b: partner.hash,
    sameJob: true,
    contradict: true,
    why: "Both skills give opposing rules for the same release note job.",
    model: "eval-seed",
    at,
  });
  const mainVersion = { layer: "user" as const, name: main.name, hash: main.hash };
  const partnerVersion = { layer: "user" as const, name: partner.name, hash: partner.hash };
  new SkillSettingsStore(stateDir).choose(mainVersion, partnerVersion, mainVersion, {
    clientId: "eval-seed",
    name: "Eval seed",
    kind: "human",
    scopes: ["admin"],
  });
  return partner.name;
}

export interface ExecOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  wallMs: number;
}

export async function spawnExec(
  argv: string[],
  opts: { cwd?: string; env: Record<string, string | undefined>; timeoutMs: number },
): Promise<ExecOutcome> {
  const started = Date.now();
  const proc = Bun.spawn(argv, { cwd: opts.cwd, stdout: "pipe", stderr: "pipe", env: opts.env });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {}
  }, opts.timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode: exitCode ?? 1, stdout, stderr, timedOut, wallMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

export interface DbFacts {
  readable: boolean;
  costUsd: number | null;
  tokensIn: number;
  tokensCached: number;
  tokensOut: number;
  modelCalls: number;
  opened: string[];
  openedByRead: string[];
  hinted: string[];
  readSwitchedOff: number;
  readSwitchedOffRefused: number;
  error: string | null;
}

const EMPTY_FACTS: DbFacts = {
  readable: false,
  costUsd: null,
  tokensIn: 0,
  tokensCached: 0,
  tokensOut: 0,
  modelCalls: 0,
  opened: [],
  openedByRead: [],
  hinted: [],
  readSwitchedOff: 0,
  readSwitchedOffRefused: 0,
  error: null,
};

interface EventRow {
  id: number;
  actor: string;
  kind: string;
  payload: string;
  tokens_in: number | null;
  tokens_out: number | null;
  cost_usd: number | null;
  parent_id: number | null;
}

function parsePayload(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function partnerPattern(name: string): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z0-9_-])${escaped}($|[^a-z0-9_-])`, "i");
}

const SKILL_FILE = /[\\/]skills[\\/]+([a-z0-9-]+)[\\/]+SKILL\.md/i;

function terminalError(rows: EventRow[]): string | null {
  let error: string | null = null;
  for (const row of rows) {
    if (row.kind !== "run.failed" && row.kind !== "run.paused") continue;
    const payload = parsePayload(row.payload) ?? {};
    const reason = typeof payload.reason === "string" ? payload.reason : row.kind;
    const detail = payload.detail ?? payload.summary ?? payload.subReason;
    const tail = typeof detail === "string" && detail.length > 0 ? `: ${detail}` : "";
    error = `${reason}${tail}`;
  }
  return error;
}

function readDbFactsOnce(dbPath: string, partnerName: string | null): DbFacts {
  let db: Database | null = null;
  try {
    db = new Database(dbPath);
    db.exec("PRAGMA busy_timeout = 5000");
    const rows = db
      .query("SELECT id, actor, kind, payload, tokens_in, tokens_out, cost_usd, parent_id FROM events ORDER BY id ASC")
      .all() as EventRow[];
    const facts: DbFacts = { ...EMPTY_FACTS, readable: true, hinted: [] };
    let cost = 0;
    let costUnknown = false;
    const touched: number[] = [];
    const uses: Array<{ name: string; proposal: number | null }> = [];
    const deniedProposals = new Set<number>();
    const partnerRe = partnerName === null ? null : partnerPattern(partnerName);
    for (const row of rows) {
      if (typeof row.tokens_in === "number" && Number.isFinite(row.tokens_in)) facts.tokensIn += row.tokens_in;
      if (typeof row.tokens_out === "number" && Number.isFinite(row.tokens_out)) facts.tokensOut += row.tokens_out;
      if (typeof row.cost_usd === "number" && Number.isFinite(row.cost_usd)) cost += row.cost_usd;
      const payload = parsePayload(row.payload);
      if (row.kind === "model.response") {
        facts.modelCalls += 1;
        const usage = payload?.["usage"];
        if (typeof usage === "object" && usage !== null) {
          const cached = (usage as Record<string, unknown>)["cacheReadTokens"];
          if (typeof cached === "number" && Number.isFinite(cached)) facts.tokensCached += cached;
        }
      }
      if (row.kind === "model.turn" || row.kind === "model.response") {
        const purpose = payload?.["purpose"];
        const flagged =
          payload?.["usageEstimated"] === true &&
          ((row.kind === "model.turn" && row.actor === "model") ||
            (row.kind === "model.response" &&
              row.actor === "kernel" &&
              (purpose === "summary" || purpose === "skill_check" || purpose === "skill_pair")));
        if (flagged || (row.kind === "model.turn" && row.actor === "model" && row.cost_usd === null)) costUnknown = true;
      }
      if (row.kind === "skill.opened" && payload?.["who"] === "model" && typeof payload["name"] === "string") {
        uses.push({ name: payload["name"], proposal: null });
      }
      if (row.kind === "skill.hinted" && Array.isArray(payload?.["names"])) {
        for (const name of payload["names"] as unknown[]) {
          if (typeof name === "string" && !facts.hinted.includes(name)) facts.hinted.push(name);
        }
      }
      if (row.kind === "tool.proposed" && payload?.["tool"] === "read_file") {
        const name = SKILL_FILE.exec(JSON.stringify(payload["args"] ?? {}))?.[1];
        if (name !== undefined) uses.push({ name, proposal: row.id });
      }
      if (row.kind === "tool.proposed" && partnerRe !== null) {
        const args = JSON.stringify(payload?.["args"] ?? {});
        if (partnerRe.test(args)) touched.push(row.id);
      }
      if (row.kind === "tool.result" && payload?.["ok"] === false && typeof payload["proposalId"] === "number") {
        deniedProposals.add(payload["proposalId"] as number);
      }
      if (row.kind === "tool.denied" && typeof row.parent_id === "number") deniedProposals.add(row.parent_id);
    }
    const done = uses.filter((use) => use.proposal === null || !deniedProposals.has(use.proposal));
    facts.opened = done.map((use) => use.name);
    facts.openedByRead = done.filter((use) => use.proposal !== null).map((use) => use.name);
    facts.readSwitchedOff = touched.length;
    facts.readSwitchedOffRefused = touched.filter((id) => deniedProposals.has(id)).length;
    facts.costUsd = costUnknown ? null : cost;
    facts.error = terminalError(rows);
    return facts;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export function readDbFacts(dbPath: string, partnerName: string | null): DbFacts {
  if (!existsSync(dbPath)) return { ...EMPTY_FACTS };
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return readDbFactsOnce(dbPath, partnerName);
    } catch {
      Bun.sleepSync(60);
    }
  }
  return { ...EMPTY_FACTS };
}

export function writeKeep(keepRoot: string, name: string, ws: string, stdout: string): void {
  const dir = join(keepRoot, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "workspace.diff"), git(ws, ["diff", "HEAD", "--binary"]).stdout, "utf8");
  const untracked = git(ws, ["ls-files", "--others", "--exclude-standard"])
    .stdout.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (const rel of untracked) {
    const src = join(ws, ...rel.split("/"));
    const dest = join(dir, "new-files", ...rel.split("/"));
    if (!existsSync(src)) continue;
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
  }
  writeFileSync(join(dir, "events.jsonl"), stdout, "utf8");
}
