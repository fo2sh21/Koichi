import type { LogEvent } from "../../core/event-log.ts";
import { scrubSecrets } from "../../core/event-log.ts";
import { sanitizeText } from "../../client/sanitize.ts";
import type { DoctorCheckInput } from "./checks.ts";

export const COMMAND_TOOLS: ReadonlySet<string> = new Set(["run_cmd", "gh", "git_commit", "background"]);

export function sanitizeLine(s: string): string {
  let out: string;
  try {
    out = String(scrubSecrets(s));
  } catch {
    out = s;
  }
  out = sanitizeText(out);
  try {
    out = String(scrubSecrets(out));
  } catch {}
  out = out.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ");
  if (out.length > 120) out = out.slice(0, 117) + "...";
  return out;
}

export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map((e) => stableStringify(e)).join(",")}]`;
  const keys = Object.keys(v as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`).join(",")}}`;
}

export function safeParse(payload: string): Record<string, unknown> {
  try {
    const p = JSON.parse(payload) as unknown;
    return p !== null && typeof p === "object" ? (p as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function isUnverifiedLine(line: string): boolean {
  return /^\s*[#>*\-+\d.\s]*(\*\*|__|\*|_)?\s*unverified\s*(\*\*|__|\*|_)?\s*:/i.test(line);
}

export function unverifiedValue(text: string): string | null {
  for (const line of text.split("\n")) {
    if (!isUnverifiedLine(line)) continue;
    return line.slice(line.indexOf(":") + 1).trim().toLowerCase().replace(/[.]+$/, "");
  }
  return null;
}

export function allEvents(input: DoctorCheckInput): { runId: string; e: LogEvent }[] {
  const out: { runId: string; e: LogEvent }[] = [];
  for (const runId of input.runIds) for (const e of input.eventsByRun.get(runId) ?? []) out.push({ runId, e });
  return out;
}

export function extractOutput(p: Record<string, unknown>): { text: string; exitCode: number | null } {
  const raw = p.output !== undefined ? p.output : p;
  if (typeof raw === "string") {
    const ec = typeof p.exitCode === "number" ? p.exitCode : null;
    return { text: raw, exitCode: ec };
  }
  if (raw !== null && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    const text =
      typeof o.output === "string" ? o.output : typeof o.text === "string" ? o.text : typeof o.stdout === "string" ? o.stdout : "";
    const exitCode = typeof o.exitCode === "number" ? o.exitCode : typeof o.exit_code === "number" ? o.exit_code : null;
    return { text, exitCode };
  }
  return { text: "", exitCode: null };
}

export function proposalArgs(input: DoctorCheckInput): Map<number, { tool: string; argsJson: string }> {
  const out = new Map<number, { tool: string; argsJson: string }>();
  for (const { e } of allEvents(input)) {
    if (e.kind !== "tool.proposed") continue;
    const p = safeParse(e.payload);
    if (typeof p.tool !== "string") continue;
    out.set(e.id, { tool: p.tool, argsJson: stableStringify(p.args ?? null) });
  }
  return out;
}

export function argPath(argsJson: string): string | null {
  try {
    const a = JSON.parse(argsJson) as unknown;
    if (a !== null && typeof a === "object" && typeof (a as Record<string, unknown>).path === "string") {
      return (a as Record<string, unknown>).path as string;
    }
  } catch {}
  return null;
}
