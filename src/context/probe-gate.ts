import type { TranscriptItem } from "../core/transcript.ts";
import { cmdFacts } from "./fold/cmd-facts.ts";
import { valueFacts } from "./fold/value-facts.ts";
import { foundFile, foundText, foundValue, sharedBasenames, type TextProbe } from "./probe-match.ts";
import { normalizeClaim } from "./source-check.ts";

export type ProbeName = "file" | "failing_command" | "first_error" | "tests" | "next_step" | "value";

export interface ProbeSpec {
  name: ProbeName;
  value: string;
  passed?: number;
  failed?: number;
  ambiguous?: boolean;
}

export interface ProbeResult {
  name: ProbeName;
  value: string;
  found: boolean;
}

export type ResolveItem = (blobRef: string) => TranscriptItem | null;

export const FACTS_HEADING = "## Facts from the run log";

const EXIT_RE = /"?exitCode"?\s*[:=]\s*(-?\d+|null)/;
const UNRUN_CMD_RE = /^(?:denied:|denied by (?:the user|an agent client)\b|not run:)/;
const MAX_FILE_PROBES = 8;
const MAX_VALUE_PROBES = 8;
const MAX_VALUE = 300;

const WRITE_TOOLS = new Set(["edit_file", "write_file", "hashline_edit", "move_path", "delete_path"]);
const DATA_FILE_RE = /\.(?:yaml|yml|json|toml|ini|cfg|conf|properties)$/i;

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const rec = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});

function resultText(item: Extract<TranscriptItem, { kind: "tool_result" }>, resolve?: ResolveItem): string {
  if (item.masked && resolve) {
    const orig = resolve(item.masked.blobRef);
    if (orig?.kind === "tool_result") return orig.content;
  }
  return item.content;
}

function parseRead(content: string): string {
  try {
    const v = JSON.parse(content) as unknown;
    if (typeof v === "string") return v;
    return str(rec(v)["content"]) ?? content;
  } catch {
    return content;
  }
}

function isDataFile(path: string): boolean {
  const base = path.split("#")[0]!.split(/[/\\]/).pop() ?? "";
  return DATA_FILE_RE.test(base);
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
  const seenPaths: string[] = [];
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
      for (const k of ["path", "to", "from", "target"]) {
        const v = str(args[k]);
        if (v !== undefined) seenPaths.push(v.split("#")[0]!);
      }
      if (WRITE_TOOLS.has(c.name) && res?.ok) {
        const path = str(args["path"]) ?? str(args["to"]);
        if (path !== undefined && !files.includes(path)) files.push(path);
      } else if (c.name === "run_cmd" && res) {
        const command = str(args["command"]) ?? str(args["cmd"]);
        if (command === undefined) continue;
        const rawText = resultText(res, resolve);
        if (!res.ok && UNRUN_CMD_RE.test(rawText.trimStart())) continue;
        const parsed = parseCmd(rawText);
        const failing = !res.ok || (parsed.exitCode !== undefined && parsed.exitCode !== 0);
        const cur = order++;
        lastRun.set(normalizeClaim(command), { command, failing, output: parsed.output, order: cur });
        valueRuns.push({ output: parsed.output, order: cur });
        const f = cmdFacts(parsed.output, failing);
        if (f.passed !== undefined || f.failed !== undefined) {
          const counts = [f.passed !== undefined ? `${f.passed} pass` : null, f.failed !== undefined ? `${f.failed} fail` : null].filter((x) => x !== null);
          tests = { name: "tests", value: counts.join(", "), ...(f.passed !== undefined ? { passed: f.passed } : {}), ...(f.failed !== undefined ? { failed: f.failed } : {}) };
        }
      } else if (c.name === "read_file" && res?.ok) {
        const path = str(args["path"]);
        if (path !== undefined && isDataFile(path)) {
          valueRuns.push({ output: parseRead(resultText(res, resolve)), order: order++ });
        }
      } else if (c.name === "todo" && Array.isArray(args["items"])) {
        const todo = (args["items"] as unknown[]).map(rec);
        const pick = todo.find((t) => t["status"] === "in_progress") ?? todo.find((t) => t["status"] === "pending");
        next = pick ? (str(pick["content"]) ?? null) : null;
      }
    }
  }
  const shared = sharedBasenames(seenPaths);
  const baseOf = (p: string): string => normalizeClaim(p).split("/").filter((s) => s !== "").pop() ?? "";
  const probes: ProbeSpec[] = files.slice(-MAX_FILE_PROBES).map((value) => ({ name: "file", value, ...(shared.has(baseOf(value)) ? { ambiguous: true } : {}) }));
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

function countFound(hay: string, n: number, words: string): boolean {
  return new RegExp(String.raw`\b${n}\s+(?:tests?\s+)?(?:${words})\b`).test(hay);
}

function found(hay: string, lines: readonly string[], p: ProbeSpec): boolean {
  switch (p.name) {
    case "file":
      return lines.some((l) => foundFile(l, p.value, p.ambiguous === true));
    case "value":
      return lines.some((l) => foundValue(l, p.value));
    case "tests":
      return (p.passed === undefined || countFound(hay, p.passed, "pass|passed|passing")) && (p.failed === undefined || countFound(hay, p.failed, "fail|failed|failing|failures?"));
    default:
      return lines.some((l) => foundText(l, p.value, p.name as TextProbe));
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
