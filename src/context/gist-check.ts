import type { TranscriptItem } from "../core/transcript.ts";
import { attachFacts, deriveProbes, factBullets, probeNote, runProbes, type ProbeResult, type ResolveItem } from "./probe-gate.ts";
import { sourceCheck, type DroppedClaim, type SourcePool } from "./source-check.ts";
import { SummaryFailed } from "./summary.ts";

export interface GistRecord {
  seqFrom: number;
  seqTo: number;
  checks: ("source" | "probe")[];
  dropped: (DroppedClaim & { pass: 1 | 2 })[];
  probes: ProbeResult[];
  resummarized: boolean;
  attached: number;
}

export interface GistCheckInput {
  items: readonly TranscriptItem[];
  previous?: string;
  span: { seqFrom: number; seqTo: number };
  pool: SourcePool;
  resolve?: ResolveItem;
  write: (items: readonly TranscriptItem[], previous?: string) => Promise<string>;
}

export async function checkedGist(input: GistCheckInput): Promise<{ text: string; record: GistRecord }> {
  const probes = deriveProbes(input.items, input.resolve);
  const first = sourceCheck(await input.write(input.items, input.previous), input.pool);
  let dropped: GistRecord["dropped"] = first.dropped.map((d) => ({ ...d, pass: 1 as const }));
  let text = first.text;
  let results = runProbes(text, probes);
  let resummarized = false;
  let missing = results.filter((r) => !r.found);
  if (missing.length > 0) {
    let retry: string | null = null;
    try {
      retry = await input.write([...input.items, { kind: "note", text: probeNote(missing) }], input.previous);
    } catch (e) {
      if (!(e instanceof SummaryFailed)) throw e;
    }
    if (retry !== null) {
      resummarized = true;
      const second = sourceCheck(retry, input.pool);
      dropped = [...dropped, ...second.dropped.map((d) => ({ ...d, pass: 2 as const }))];
      text = second.text;
      results = runProbes(text, probes);
      missing = results.filter((r) => !r.found);
    }
  }
  const bullets = factBullets(missing);
  return {
    text: attachFacts(text, bullets),
    record: { ...input.span, checks: ["source", "probe"], dropped, probes: results, resummarized, attached: bullets.length },
  };
}
