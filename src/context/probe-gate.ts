import type { TranscriptItem } from "../core/transcript.ts";
import { cmdFacts } from "./fold/cmd-facts.ts";
import { valueFacts } from "./fold/value-facts.ts";
import { normalizeClaim } from "./source-check.ts";

export type ProbeName = "file" | "failing_command" | "first_error" | "tests" | "next_step" | "value";

export interface ProbeSpec {
  name: ProbeName;
  value: string;
  passed?: number;
  failed?: number;
}

export interface ProbeResult {
  name: ProbeName;
  value: string;
  found: boolean;
}

export type ResolveItem = (blobRef: string) => TranscriptItem | null;

export const FACTS_HEADING = "## Facts from the run log";

const EXIT_RE = /"?exitCode"?\s*[:=]\s*(-?\d+|null)/;
const MAX_FILE_PROBES = 8;
const MAX_VALUE_PROBES = 8;
const MAX_VALUE = 300;

const WRITE_TOOLS = new Set(["edit_file", "write_file", "hashline_edit", "move_path", "delete_path"]);

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const rec = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});

function resultText(item: Extract<TranscriptItem, { kind: "tool_result" }>, resolve?: ResolveItem): string {
  if (item.masked && resolve) {
    const orig = resolve(item.masked.blobRef);
    if (orig?.kind === "tool_result") return orig.content;
  }
  return item.content;
}

function parseCmd(content: string): { exitCode: number | null | undefined; output: string } {
  try {
    const v = rec(JSON.parse(content) as unknown);
    const exitCode = typeof v["exitCode"] === "number" ? v["exitCode"] : v["exitCode"] === null ? null : undefined;
    return { exitCode, output: str(v["output"]) ?? str(v["error"]) ?? content };
  } catch {
    const m = EXIT_RE.exec(content);
    return { exitCode: m === null ? undefined : m[1] === "null" ? null : Number(m[1]), output: content };
  }
}

export function deriveProbes(items: readonly TranscriptItem[], resolve?: ResolveItem): ProbeSpec[] {
  const results = new Map<string, Extract<TranscriptItem, { kind: "tool_result" }>>();
  for (const i of items) if (i.kind === "tool_result") results.set(i.toolCallId, i);
  const files: string[] = [];
  const lastRun = new Map<string, { command: string; failing: boolean; output: string; order: number }>();
  const valueRuns: { output: string; order: number }[] = [];
  let tests: ProbeSpec | null = null;
  let next: string | null = null;
  let order = 0;
  for (const i of items) {
    if (i.kind !== "assistant") continue;
    for (const c of i.toolCalls) {
      const args = rec(c.args);
      const res = results.get(c.id);
      if (WRITE_TOOLS.has(c.name) && res?.ok) {
        const path = str(args["path"]) ?? str(args["to"]);
        if (path !== undefined && !files.includes(path)) files.push(path);
      } else if (c.name === "run_cmd" && res) {
        const command = str(args["command"]) ?? str(args["cmd"]);
        if (command === undefined) continue;
        const parsed = parseCmd(resultText(res, resolve));
        const failing = !res.ok || (parsed.exitCode !== undefined && parsed.exitCode !== 0);
        const cur = order++;
        lastRun.set(normalizeClaim(command), { command, failing, output: parsed.output, order: cur });
        valueRuns.push({ output: parsed.output, order: cur });
        const f = cmdFacts(parsed.output, failing);
        if (f.passed !== undefined || f.failed !== undefined) {
          const counts = [f.passed !== undefined ? `${f.passed} pass` : null, f.failed !== undefined ? `${f.failed} fail` : null].filter((x) => x !== null);
          tests = { name: "tests", value: counts.join(", "), ...(f.passed !== undefined ? { passed: f.passed } : {}), ...(f.failed !== undefined ? { failed: f.failed } : {}) };
        }
      } else if (c.name === "todo" && Array.isArray(args["items"])) {
        const todo = (args["items"] as unknown[]).map(rec);
        const pick = todo.find((t) => t["status"] === "in_progress") ?? todo.find((t) => t["status"] === "pending");
        next = pick ? (str(pick["content"]) ?? null) : null;
      }
    }
  }
  const probes: ProbeSpec[] = files.slice(-MAX_FILE_PROBES).map((value) => ({ name: "file", value }));
  const failing = [...lastRun.values()].filter((r) => r.failing).sort((a, b) => b.order - a.order)[0];
  if (failing) {
    probes.push({ name: "failing_command", value: failing.command.slice(0, MAX_VALUE) });
    const first = cmdFacts(failing.output, true).firstError;
    if (first !== undefined) probes.push({ name: "first_error", value: first });
  }
  if (tests !== null) probes.push(tests);
  if (next !== null && next.trim() !== "") probes.push({ name: "next_step", value: next.slice(0, MAX_VALUE) });
  const seenValues = new Set<string>();
  let valueCount = 0;
  for (const r of [...valueRuns].sort((a, b) => b.order - a.order)) {
    for (const f of valueFacts(r.output)) {
      if (seenValues.has(f)) continue;
      seenValues.add(f);
      if (valueCount >= MAX_VALUE_PROBES) break;
      probes.push({ name: "value", value: f });
      valueCount++;
    }
    if (valueCount >= MAX_VALUE_PROBES) break;
  }
  return probes;
}

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const DISAVOW = /\b(?:wrong|incorrect|invalid|not|instead|no longer|outdated|stale|bogus)\b|n't\b/;

// A bare basename counts; a path naming another folder for that basename does not (#223).
function foundFile(hay: string, path: string): boolean {
  const segs = normalizeClaim(path).split("/").filter((s) => s !== "" && s !== ".");
  const base = segs.pop();
  if (base === undefined) return false;
  if (segs.length === 0) return new RegExp(`(?<![a-z0-9_-])${esc(base)}(?![a-z0-9_-])`).test(hay);
  const re = new RegExp(`(?<![a-z0-9_.-])((?:[a-z0-9_.@~-]+/)*)${esc(base)}(?![a-z0-9_-])`, "g");
  for (const m of hay.matchAll(re)) {
    const dirs = m[1]!.split("/").filter((s) => s !== "" && s !== ".");
    if (dirs.length === 0) return true;
    const tail = segs.slice(-dirs.length);
    if (dirs.slice(-tail.length).join("/") === tail.join("/") && (tail.length === dirs.length || dirs.length > segs.length)) return true;
  }
  return false;
}

function clauseAt(hay: string, start: number, end: number): string {
  const before = hay.slice(0, start);
  const from = Math.max(before.lastIndexOf(". "), before.lastIndexOf(";"), before.lastIndexOf(",")) + 1;
  const rest = hay.slice(end).search(/\. |\.$|[;,]/);
  return hay.slice(from, rest < 0 ? hay.length : end + rest);
}

function countFound(hay: string, n: number, words: string): boolean {
  return new RegExp(String.raw`\b${n}\s+(?:tests?\s+)?(?:${words})\b`).test(hay);
}

function foundValue(hay: string, value: string): boolean {
  const eq = value.indexOf("=");
  if (eq < 0) return false;
  const key = normalizeClaim(value.slice(0, eq));
  const val = normalizeClaim(value.slice(eq + 1));
  if (!key || !val) return false;
  const re = new RegExp(`(?<![a-z0-9_])${esc(key)}(?:\\s*=\\s*|\\s*:\\s*|\\s+)${esc(val)}(?![A-Za-z0-9_])`, "g");
  // A clause that disowns the value ("port=8080 is wrong") does not count as stating it (#223).
  for (const m of hay.matchAll(re)) if (!DISAVOW.test(clauseAt(hay, m.index, m.index + m[0].length))) return true;
  return false;
}

function found(hay: string, lines: readonly string[], p: ProbeSpec): boolean {
  switch (p.name) {
    case "file":
      return foundFile(hay, p.value);
    case "value":
      return lines.some((l) => foundValue(l, p.value));
    case "tests":
      return (p.passed === undefined || countFound(hay, p.passed, "pass|passed|passing")) && (p.failed === undefined || countFound(hay, p.failed, "fail|failed|failing|failures?"));
    default:
      return hay.includes(normalizeClaim(p.value));
  }
}

export function runProbes(summary: string, probes: readonly ProbeSpec[]): ProbeResult[] {
  const hay = normalizeClaim(summary);
  const lines = summary.split(/\r?\n/).map(normalizeClaim);
  return probes.map((p) => ({ name: p.name, value: p.value, found: found(hay, lines, p) }));
}

const LABELS: Record<ProbeName, string> = {
  file: "File touched",
  failing_command: "Last failing command",
  first_error: "Its first error line",
  tests: "Tests in the last counted run",
  next_step: "Next step from the todo list",
  value: "Value printed once",
};

export function factBullets(missing: readonly ProbeResult[]): string[] {
  return missing.map((p) => `- ${LABELS[p.name]}: ${p.value.replace(/\r?\n/g, " ")}`);
}

export function attachFacts(text: string, bullets: readonly string[]): string {
  if (bullets.length === 0) return text;
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trimEnd() === FACTS_HEADING);
  if (start < 0) return `${text}\n\n${FACTS_HEADING}\n${bullets.join("\n")}`;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i]!.startsWith("## ")) {
      end = i;
      break;
    }
  }
  while (end > start + 1 && lines[end - 1]!.trim() === "") end--;
  const have = new Set(lines.slice(start + 1, end).map((l) => l.trimEnd()));
  const fresh = bullets.filter((b) => !have.has(b));
  if (fresh.length === 0) return text;
  return [...lines.slice(0, end), ...fresh, ...lines.slice(end)].join("\n");
}

export function probeNote(missing: readonly ProbeResult[]): string {
  return `Your summary must state these facts from the run log, copied exactly:\n${factBullets(missing).join("\n")}`;
}
