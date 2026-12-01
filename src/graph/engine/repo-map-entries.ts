import { collectToolCallIds, scrubTranscriptItem, type TranscriptEntry, type TranscriptItem } from "../../core/transcript.ts";
import { indexServiceFor } from "../../index/services.ts";
import { repoMapView } from "../../index/views.ts";
import type { GraphExecutorOptions } from "./types.ts";

const MAP_ID = /^hmap\d+_0$/;

function delivered(transcript: readonly TranscriptItem[]): boolean {
  const ids = new Set<string>();
  for (const item of transcript) {
    if (item.kind === "assistant") for (const c of item.toolCalls) if (c.name === "repo_map" && MAP_ID.test(c.id)) ids.add(c.id);
  }
  return transcript.some((i) => i.kind === "tool_result" && i.ok && ids.has(i.toolCallId));
}

export async function repoMapEntries(opts: GraphExecutorOptions, transcript: readonly TranscriptItem[]): Promise<TranscriptEntry[]> {
  if (!opts.codeGraph?.repoMap || !opts.stateDir || delivered(transcript)) return [];
  let map: string;
  try {
    map = await repoMapView(indexServiceFor(opts.projectRoot, opts.stateDir));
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
    { source: "harness", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id, idGenerated: false, name: "repo_map", args: {} }] } },
    { source: "project_file", item: result },
  ];
}
