import { collectToolCallIds, scrubTranscriptItem, type TranscriptEntry, type TranscriptItem } from "../../core/transcript.ts";
import { taskFocusFiles } from "../../index/focus.ts";
import { indexServiceFor } from "../../index/services.ts";
import { repoMapView } from "../../index/views.ts";
import { check } from "../../gateway/gateway.ts";
import type { GraphExecutorOptions } from "./types.ts";

const MAP_ID = /^hmap\d+_0$/;
export const REPO_MAP_BUDGET = 500;

function delivered(transcript: readonly TranscriptItem[]): boolean {
  const ids = new Set<string>();
  for (const item of transcript) {
    if (item.kind === "assistant") for (const c of item.toolCalls) if (c.name === "repo_map" && MAP_ID.test(c.id)) ids.add(c.id);
  }
  return transcript.some((i) => i.kind === "tool_result" && i.ok && ids.has(i.toolCallId));
}

function mapAllowed(opts: GraphExecutorOptions): boolean {
  if (!opts.registry) return false;
  const v = check("repo_map", {}, {
    registry: opts.registry,
    mode: opts.mode,
    projectRoot: opts.projectRoot,
    outsideRootPolicy: opts.outsideRootPolicy,
    stateDir: opts.stateDir,
    harnessRoot: opts.harnessRoot,
    approvalsAllow: opts.approvalsAllow,
    ...(opts.projectGrants ? { projectGrants: opts.projectGrants } : {}),
    ...(opts.permissions ? { permissions: opts.permissions } : {}),
  });
  return v.verdict === "allow";
}

export async function repoMapEntries(opts: GraphExecutorOptions, transcript: readonly TranscriptItem[]): Promise<TranscriptEntry[]> {
  if (!opts.codeGraph?.repoMap || !opts.stateDir || delivered(transcript)) return [];
  if (!mapAllowed(opts)) return [];
  const task = transcript.find((i) => i.kind === "user_text");
  if (!task || task.kind !== "user_text") return [];
  let map: string;
  let focus: string[];
  try {
    const svc = indexServiceFor(opts.projectRoot, opts.stateDir);
    if (svc.dirty) await svc.refresh();
    focus = taskFocusFiles(svc, task.text);
    map = await repoMapView(svc, focus, REPO_MAP_BUDGET);
  } catch {
    return [];
  }
  if (map.trim() === "") return [];
  const used = collectToolCallIds(transcript);
  let n = transcript.filter((i) => i.kind === "assistant").length;
  while (used.has(`hmap${n}_0`)) n++;
  const id = `hmap${n}_0`;
  const result = scrubTranscriptItem({ kind: "tool_result", toolCallId: id, ok: true, content: map }).item;
  return [
    { source: "harness", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id, idGenerated: false, name: "repo_map", args: focus.length > 0 ? { focus } : {} }] } },
    { source: "project_file", item: result },
  ];
}
