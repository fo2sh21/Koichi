import { isAbsolute, relative, resolve } from "node:path";
import type { TranscriptItem } from "../core/transcript.ts";
import { matchesGlob } from "../tools/search_common.ts";
import type { Skill } from "./types.ts";

const FILE_TOOLS = new Set(["read_file", "write_file", "edit_file", "hashline_edit", "move_path", "delete_path"]);

export function touchedRelativePaths(transcript: readonly TranscriptItem[], projectRoot: string): string[] {
  const okById = new Map<string, boolean>();
  for (const item of transcript) {
    if (item.kind === "tool_result" && !okById.has(item.toolCallId)) okById.set(item.toolCallId, item.ok);
  }
  const root = resolve(projectRoot);
  const seen = new Set<string>();
  for (const item of transcript) {
    if (item.kind !== "assistant") continue;
    for (const call of item.toolCalls) {
      if (!FILE_TOOLS.has(call.name)) continue;
      if (/^hfile\d+_\d+$/.test(call.id)) continue;
      if (okById.get(call.id) !== true) continue;
      const args = call.args as Record<string, unknown> | null;
      if (!args || typeof args !== "object") continue;
      const rawPaths = call.name === "move_path" ? [args.to, args.from] : [args.path];
      for (const raw of rawPaths) {
        if (typeof raw !== "string" || raw.length === 0) continue;
        const abs = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
        const rel = relative(root, abs).replaceAll("\\", "/");
        if (rel === "" || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) continue;
        seen.add(rel);
      }
    }
  }
  return [...seen];
}

export function matchesAnyPath(skill: Pick<Skill, "paths">, touchedPaths: readonly string[]): boolean {
  if (skill.paths.length === 0) return true;
  if (touchedPaths.length === 0) return false;
  for (const pattern of skill.paths) {
    const clean = pattern.replaceAll("\\", "/");
    for (const path of touchedPaths) {
      if (matchesGlob(path, clean)) return true;
    }
  }
  return false;
}
