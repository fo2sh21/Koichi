import { resolve, sep } from "node:path";
import { unscrubHomeDir } from "../core/checkpoint-multipath.ts";
import { scrubStringWithFlag } from "../core/scrub.ts";
import { estimateTokens } from "../context/measure.ts";
import type { SqlDb as Database } from "../core/sqlite.ts";
import type {
  SkillCheckWire,
  SkillEntryWire,
  SkillPairWire,
  SkillSummaryPairWire,
  SkillsListResult,
} from "../protocol/skills.ts";
import { plainLine } from "../outside/card.ts";
import { norm } from "../tools/paths.ts";
import { skillBodyText } from "./body.ts";
import { escapeSkillText, skillListText } from "./list.ts";
import type { SkillSet } from "./skill-set.ts";
import { skillVersionOf, type SkillStatus } from "./skill-status.ts";
import type { Skill, SkillPair } from "./types.ts";

export const MAX_SKILL_LIST_BYTES = 1024 * 1024;
const ALLOWED_TOOLS_NOTE = "ignored by Koichi";

export interface SkillOpenStat {
  opens: number;
  lastOpened: string | null;
}

export function safeSkillLine(text: string, max?: number): string {
  const escaped = plainLine(escapeSkillText(scrubStringWithFlag(String(text)).out));
  if (max === undefined || escaped.length <= max) return escaped;
  return `${escaped.slice(0, max)}…`;
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export function skillOpenStats(db: Database, runIds: readonly string[]): Map<string, SkillOpenStat> {
  const out = new Map<string, SkillOpenStat>();
  const ids = [...new Set(runIds)];
  for (let at = 0; at < ids.length; at += 400) {
    const chunk = ids.slice(at, at + 400);
    const marks = chunk.map(() => "?").join(",");
    const rows = db
      .query(`SELECT ts, payload FROM events WHERE run_id IN (${marks}) AND kind = 'skill.opened' ORDER BY id ASC`)
      .all(...chunk) as { ts: string; payload: string }[];
    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.payload);
      } catch {
        continue;
      }
      if (typeof parsed !== "object" || parsed === null) continue;
      const name = (parsed as Record<string, unknown>)["name"];
      if (typeof name !== "string" || name.length === 0) continue;
      const cur = out.get(name);
      out.set(name, {
        opens: (cur?.opens ?? 0) + 1,
        lastOpened: typeof row.ts === "string" && row.ts.length > 0 ? row.ts : cur?.lastOpened ?? null,
      });
    }
  }
  return out;
}

export function projectSkillRunIds(db: Database, projectRoot: string): string[] {
  const wanted = norm(resolve(projectRoot));
  const rows = db
    .query(
      "SELECT ps.project_root AS root, pr.turn_run_id AS runId FROM proj_sessions ps JOIN proj_session_runs pr ON pr.run_id = ps.run_id WHERE ps.deleted = 0",
    )
    .all() as { root: string; runId: string }[];
  const out: string[] = [];
  for (const row of rows) {
    if (typeof row.root !== "string" || typeof row.runId !== "string") continue;
    if (norm(resolve(unscrubHomeDir(row.root))) === wanted) out.push(row.runId);
  }
  return out;
}

function comparablePath(path: string): string {
  const full = resolve(path);
  return process.platform === "win32" ? full.toLowerCase() : full;
}

function listLineOf(skill: Skill): string {
  const text = skillListText({ skills: [skill], windowTokens: 100_000_000 });
  return text.split("\n").find((line) => line.startsWith("- ")) ?? "";
}

function effectiveUse(status: SkillStatus): "automatic" | "manual" | "off" {
  if (status.setting.use === "off") return "off";
  return status.manual ? "manual" : "automatic";
}

function checkWire(status: SkillStatus): SkillCheckWire | null {
  const check = status.check;
  if (!check) return null;
  return {
    outcome: check.outcome,
    findings: check.findings.map((f) => ({ kind: safeSkillLine(f.kind, 120), quote: safeSkillLine(f.quote, 500) })),
    model: safeSkillLine(check.model, 200),
    at: safeSkillLine(check.at, 80),
  };
}

interface BuiltEntry {
  name: string;
  layer: "user" | "project";
  hash: string;
  base: SkillEntryWire;
  short: SkillEntryWire;
}

function pairWithWire(pair: SkillPair, other: string): SkillPairWire {
  return {
    other: safeSkillLine(other, 128),
    contradict: pair.contradict,
    why: safeSkillLine(pair.why, 500),
    model: safeSkillLine(pair.model, 200),
    at: safeSkillLine(pair.at, 80),
  };
}

function buildEntries(set: SkillSet, opens: ReadonlyMap<string, SkillOpenStat>): { entries: BuiltEntry[]; pairs: SkillSummaryPairWire[] } {
  const skills = set.all();
  const byHash = new Map<string, Skill>();
  for (const skill of skills) if (!byHash.has(skill.hash)) byHash.set(skill.hash, skill);

  const livePairs: { pair: SkillPair; a: Skill; b: Skill }[] = [];
  const pairsByName = new Map<string, { pair: SkillPair; other: string }[]>();
  for (const pair of set.checkStore.allPairs()) {
    if (!pair.sameJob) continue;
    const a = byHash.get(pair.a);
    const b = byHash.get(pair.b);
    if (!a || !b || a.name === b.name) continue;
    const chosen = set.settingsStore.chosen(skillVersionOf(a), skillVersionOf(b));
    if (chosen !== null) continue;
    livePairs.push({ pair, a, b });
    if (!pairsByName.has(a.name)) pairsByName.set(a.name, []);
    if (!pairsByName.has(b.name)) pairsByName.set(b.name, []);
    pairsByName.get(a.name)!.push({ pair, other: b.name });
    pairsByName.get(b.name)!.push({ pair, other: a.name });
  }
  livePairs.sort((x, y) => x.a.name.localeCompare(y.a.name) || x.b.name.localeCompare(y.b.name));

  const summaryPairs: SkillSummaryPairWire[] = livePairs.map(({ pair, a, b }) => ({
    a: safeSkillLine(a.name, 128),
    b: safeSkillLine(b.name, 128),
    contradict: pair.contradict,
    why: safeSkillLine(pair.why, 500),
    model: safeSkillLine(pair.model, 200),
    at: safeSkillLine(pair.at, 80),
  }));

  const allWarnings = set.warnings().map((w) => ({ path: comparablePath(w.path), message: w.message }));
  const entries: BuiltEntry[] = [];
  for (const skill of skills) {
    const status = set.status(skill.name) ?? set.statuses().find((s) => s.name === skill.name)!;
    const stat = opens.get(skill.name);
    const entryWarnings: string[] = [];
    const dir = comparablePath(skill.dir);
    const inside = dir.endsWith(sep) ? dir : dir + sep;
    for (const warning of allWarnings) {
      if (warning.path === dir || warning.path.startsWith(inside)) entryWarnings.push(safeSkillLine(warning.message, 500));
    }
    if (status.warning) {
      const text = safeSkillLine(status.warning, 500);
      if (!entryWarnings.includes(text)) entryWarnings.push(text);
    }
    const ownPairs = (pairsByName.get(skill.name) ?? [])
      .map(({ pair, other }) => pairWithWire(pair, other))
      .sort((x, y) => x.other.localeCompare(y.other));
    const base: SkillEntryWire = {
      name: safeSkillLine(skill.name, 128),
      layer: skill.layer,
      dir: safeSkillLine(skill.dir, 1000),
      description: safeSkillLine(skill.description, 300),
      hash: skill.hash,
      status: status.state,
      ...(status.reason !== undefined ? { reason: safeSkillLine(status.reason, 500) } : {}),
      setting: effectiveUse(status),
      pinned: status.setting.pinned === true,
      accepted: status.setting.acceptedHash === skill.hash,
      manual: status.manual,
      usable: status.usable,
      opens: stat?.opens ?? 0,
      lastOpened: stat?.lastOpened ?? null,
      tokens: { list: estimateTokens(listLineOf(skill)), body: estimateTokens(skillBodyText({ skill })) },
      allowedTools: skill.allowedTools.map((t) => safeSkillLine(t, 120)),
      allowedToolsNote: ALLOWED_TOOLS_NOTE,
      check: checkWire(status),
      pairs: ownPairs,
      warnings: entryWarnings,
    };
    const short: SkillEntryWire = {
      name: base.name,
      layer: base.layer,
      dir: "",
      description: "",
      hash: base.hash,
      status: base.status,
      ...(base.reason !== undefined ? { reason: base.reason } : {}),
      setting: base.setting,
      pinned: base.pinned,
      accepted: base.accepted,
      manual: base.manual,
      usable: base.usable,
      opens: base.opens,
      lastOpened: base.lastOpened,
      tokens: { list: 0, body: 0 },
      allowedTools: [],
      allowedToolsNote: ALLOWED_TOOLS_NOTE,
      check: null,
      pairs: [],
      warnings: [],
      omitted: true,
    };
    entries.push({ name: skill.name, layer: skill.layer, hash: skill.hash, base, short });
  }
  return { entries, pairs: summaryPairs };
}

function shortWithoutReason(base: SkillEntryWire): SkillEntryWire {
  const { reason: _reason, ...rest } = base;
  return {
    ...rest,
    dir: "",
    description: "",
    tokens: { list: 0, body: 0 },
    allowedTools: [],
    check: null,
    pairs: [],
    warnings: [],
    omitted: true,
  };
}

function fitEntries(entries: readonly BuiltEntry[], pairs: readonly SkillSummaryPairWire[], warnings: readonly string[]): SkillEntryWire[] {
  const n = entries.length;
  if (n === 0) return [];
  const baseBytes = jsonBytes({ skills: [], pairs, warnings });
  const suffixCost = (shorts: readonly SkillEntryWire[]): number[] => {
    const suffix = new Array<number>(n + 1).fill(0);
    for (let i = n - 1; i >= 0; i--) suffix[i] = suffix[i + 1]! + jsonBytes(shorts[i]!) + 1;
    return suffix;
  };
  let shorts = entries.map((entry) => entry.short);
  let suffix = suffixCost(shorts);
  // The list JSON adds each entry with one comma and has one fewer comma than entries.
  if (baseBytes + suffix[0]! - 1 > MAX_SKILL_LIST_BYTES) {
    shorts = entries.map((entry) => shortWithoutReason(entry.base));
    suffix = suffixCost(shorts);
  }
  if (baseBytes + suffix[0]! - 1 > MAX_SKILL_LIST_BYTES) {
    shorts = entries.map((entry) => ({ ...shortWithoutReason(entry.base), lastOpened: null, allowedToolsNote: "" }));
    suffix = suffixCost(shorts);
  }
  const out: SkillEntryWire[] = [];
  let used = baseBytes;
  let exhausted = false;
  for (let i = 0; i < n; i++) {
    const entry = entries[i]!;
    if (!exhausted) {
      const added = jsonBytes(entry.base) + 1;
      if (used + added + suffix[i + 1]! <= MAX_SKILL_LIST_BYTES + 1) {
        out.push(entry.base);
        used += added;
        continue;
      }
      exhausted = true;
    }
    out.push(shorts[i]!);
    used += jsonBytes(shorts[i]!) + 1;
  }
  return out;
}

const MAX_TOP_PAIRS_BYTES = 256 * 1024;
const MAX_WARNINGS_BYTES = 128 * 1024;

function fitWarnings(warnings: readonly string[]): string[] {
  const out: string[] = [];
  let used = 0;
  for (const text of warnings) {
    const bytes = Buffer.byteLength(JSON.stringify(text), "utf8") + 1;
    if (used + bytes > MAX_WARNINGS_BYTES) break;
    out.push(text);
    used += bytes;
  }
  return out;
}

function fitPairs(pairs: readonly SkillSummaryPairWire[]): SkillSummaryPairWire[] {
  const out: SkillSummaryPairWire[] = [];
  let used = 0;
  for (const pair of pairs) {
    const bytes = jsonBytes(pair) + 1;
    if (used + bytes > MAX_TOP_PAIRS_BYTES) break;
    out.push(pair);
    used += bytes;
  }
  return out;
}

export function buildSkillReport(set: SkillSet, opens: ReadonlyMap<string, SkillOpenStat> = new Map()): SkillsListResult {
  const warnings = fitWarnings(set.warnings().map((w) => safeSkillLine(`${w.path}: ${w.message}`, 700)));
  const built = buildEntries(set, opens);
  const pairs = fitPairs(built.pairs);
  return { skills: fitEntries(built.entries, pairs, warnings), pairs, warnings };
}
