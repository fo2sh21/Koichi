import { sha256Hex } from "../../core/state-dir.ts";
import { canonicalJson } from "../../core/jcs.ts";
import { parseCommand } from "../../tools/run_cmd/parse.ts";
import { exeBaseOf } from "../../tools/run_cmd/table.ts";
import { runCmdWriteTargetDetails } from "../../tools/run_cmd/write-targets.ts";

/** What a call acts on, so a reworded call at the same thing counts as the same attempt. */
export function reviewTargetKey(input: { tool: string; args: unknown; abs: string | undefined; projectRoot?: string }): string {
  const { tool, args, abs } = input;
  const rec = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
  const raw = tool === "run_cmd" ? commandTarget(args, rec, input.projectRoot) : (abs ?? urlTarget(rec) ?? canonicalJson(args ?? null));
  return sha256Hex(`${tool}\n${raw}`).slice(0, 32);
}

function urlTarget(rec: Record<string, unknown>): string | undefined {
  if (typeof rec.url !== "string") return undefined;
  try {
    const url = new URL(rec.url);
    return `${url.host}${url.pathname}`;
  } catch {
    return undefined;
  }
}

function commandTarget(args: unknown, rec: Record<string, unknown>, projectRoot: string | undefined): string {
  if (projectRoot !== undefined) {
    try {
      const paths = runCmdWriteTargetDetails(args, projectRoot).map((t) => t.path);
      if (paths.length > 0) return [...new Set(paths)].sort().join("\n");
    } catch {}
  }
  const parsed = parseCommand(String(rec.command ?? ""));
  if (!parsed.ok) return String(rec.command ?? "").trim();
  return parsed.chain.stages
    .map(({ argv }) => `${exeBaseOf(argv[0] ?? "")} ${argv.slice(1).find((a) => !a.startsWith("-")) ?? ""}`)
    .join("\n");
}
