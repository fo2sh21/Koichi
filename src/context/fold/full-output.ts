import type { SqlDb as Database } from "../../core/sqlite.ts";
import { chainHistory } from "./chain.ts";
import { transcriptIndex } from "../recall/transcript-index.ts";

export const FOLD_MARKER_RE = /\.\.\. \[\d+ chars omitted\] \.\.\./;

export type FullOutput = (toolCallId: string) => string | undefined;

function extractText(payload: string): string | undefined {
  try {
    const p = JSON.parse(payload) as Record<string, unknown>;
    const out = p["output"];
    if (typeof out === "object" && out !== null) {
      const s = (out as Record<string, unknown>)["output"];
      if (typeof s === "string") return s;
    } else if (typeof out === "string") return out;
    const err = p["error"];
    if (typeof err === "string") return err;
    return undefined;
  } catch {
    return undefined;
  }
}

export function fullOutputResolver(db: Database, runId: string): FullOutput {
  let built = false;
  const byCall = new Map<string, string | undefined>();
  function build(): void {
    if (built) return;
    built = true;
    try {
      const h = chainHistory(db, runId);
      const bySeq = new Map<number, string>();
      for (const e of h.events) bySeq.set(e.seq, e.payload);
      for (const [toolCallId, seq] of transcriptIndex(db, h).resultSeqByCall) {
        const payload = bySeq.get(seq);
        byCall.set(toolCallId, payload === undefined ? undefined : extractText(payload));
      }
    } catch {
      return;
    }
  }
  return (toolCallId: string): string | undefined => {
    build();
    return byCall.get(toolCallId);
  };
}
