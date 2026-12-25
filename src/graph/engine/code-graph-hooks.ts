import { existingIndexService } from "../../index/services.ts";
import { checkReadPath } from "../../tools/read_file.ts";
import { hashFileSync } from "../../tools/read-set.ts";
import { rememberSeen, seenSpanOf } from "../../tools/seen-reads.ts";
import type { RunContext } from "./run-context.ts";
import { resolveOutputBudget } from "./tool-result.ts";

const WRITERS = new Set(["write_file", "edit_file", "hashline_edit", "move_path", "delete_path"]);

function readTarget(toolName: string, args: unknown): string | null {
  const a = (args ?? {}) as { handle?: unknown; target?: unknown };
  const v = toolName === "read_symbol" ? a.handle : toolName === "outline" ? a.target : undefined;
  return typeof v === "string" ? v : null;
}

export function afterCodeGraphTool(rc: RunContext, toolName: string, args: unknown, output: unknown, abs: string | undefined): void {
  const { opts } = rc;
  if (!opts.codeGraph?.enabled || !opts.stateDir) return;
  if (toolName === "read_file" && abs && opts.codeGraph.seenReads !== false) noteSeenRead(rc, abs, output);
  if (WRITERS.has(toolName)) {
    const svc = existingIndexService(opts.projectRoot, opts.stateDir);
    if (!svc) return;
    if (toolName === "move_path") svc.hint(null);
    else if (abs) void svc.onWrite([abs]).catch(() => undefined);
    return;
  }
  const target = readTarget(toolName, args);
  if (target === null || typeof output !== "string") return;
  const path = target.split("#")[0]!;
  if (!output.startsWith(`${path}  `) && !output.startsWith(`${target}  `)) return;
  if (output.includes("has parse errors")) return;
  const r = checkReadPath({ path }, opts.projectRoot, { stateDir: opts.stateDir, harnessRoot: opts.harnessRoot, suggest: false });
  if ("reason" in r) return;
  const live = hashFileSync(r.abs);
  if (live !== null) rc.readSet[r.abs] = live;
}

function noteSeenRead(rc: RunContext, abs: string, output: unknown): void {
  const span = seenSpanOf(output);
  if (!span || JSON.stringify(output).length > resolveOutputBudget(rc)) return;
  const live = hashFileSync(abs);
  if (live !== null) rememberSeen(rc.seenReads, abs, live, span.from, span.to);
}
