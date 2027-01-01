import type { LogEvent } from "../core/event-log.ts";
import { readProgramParts } from "../core/program-attribution.ts";
import type { EventItem } from "../protocol/events.ts";
import { clip, finish, scrubText } from "./project-items.ts";
import type { ProjectOptions } from "./project.ts";

export function projectTranscriptRewrite(row: LogEvent, payload: Record<string, unknown>): EventItem | null {
  if (payload["kind"] !== "compaction" && payload["kind"] !== "fold") return null;
  const supersedes = payload["supersedes"];
  const items = payload["items"];
  return finish({
    type: "compaction",
    turnId: row.run_id,
    before: Array.isArray(supersedes) ? supersedes.length : 0,
    after: Array.isArray(items) ? items.length : 0,
  });
}

type TranscriptPiece = { kind: "user" | "assistant" | "reasoning"; text: string };

function transcriptPieces(item: unknown): TranscriptPiece[] {
  if (typeof item !== "object" || item === null) return [];
  const rec = item as Record<string, unknown>;
  if (rec["kind"] === "user_text" && typeof rec["text"] === "string") return [{ kind: "user", text: rec["text"] }];
  if (rec["kind"] !== "assistant") return [];
  const out: TranscriptPiece[] = [];
  const reasoning = rec["reasoning"];
  if (Array.isArray(reasoning)) {
    const parts: string[] = [];
    for (const block of reasoning) {
      if (typeof block === "object" && block !== null && typeof (block as Record<string, unknown>)["text"] === "string") {
        parts.push((block as Record<string, unknown>)["text"] as string);
      }
    }
    if (parts.length > 0) out.push({ kind: "reasoning", text: parts.join("\n") });
  }
  if (typeof rec["text"] === "string" && rec["text"].length > 0) out.push({ kind: "assistant", text: rec["text"] });
  return out;
}

export function projectTranscriptAppend(
  row: LogEvent,
  payload: Record<string, unknown>,
  opts: ProjectOptions,
): EventItem[] {
  const out: EventItem[] = [];
  if (typeof opts.loadBlob !== "function") return out;
  const metas = payload["items"];
  if (!Array.isArray(metas)) return out;
  for (const meta of metas) {
    if (typeof meta !== "object" || meta === null) continue;
    const ref = (meta as Record<string, unknown>)["blobRef"];
    if (typeof ref !== "string") continue;
    let decoded: unknown;
    try {
      decoded = opts.loadBlob(ref);
    } catch {
      continue;
    }
    const idx = (meta as Record<string, unknown>)["idx"];
    const rawProgram = (meta as Record<string, unknown>)["program"];
    const program = typeof rawProgram === "string" && rawProgram.length > 0 ? clip(scrubText(rawProgram), 256) : undefined;
    const rawProgramText = (meta as Record<string, unknown>)["programText"];
    const programText =
      typeof rawProgramText === "string" && rawProgramText.length > 0 ? clip(scrubText(rawProgramText), 65536) : undefined;
    const programParts = readProgramParts((meta as Record<string, unknown>)["programParts"])
      ?.map((part) => ({ program: clip(scrubText(part.program), 256), text: clip(scrubText(part.text), 65536) }))
      .filter((part) => part.program.length > 0 && part.text.length > 0);
    const itemId = `${row.id}:${typeof idx === "number" ? idx : 0}`;
    for (const piece of transcriptPieces(decoded)) {
      const text = clip(scrubText(piece.text), 65536);
      if (!text) continue;
      const item =
        piece.kind === "user"
          ? finish({
              type: "user_message",
              turnId: row.run_id,
              text,
              ...(program !== undefined ? { program } : {}),
              ...(programText !== undefined ? { programText } : {}),
              ...(programParts !== undefined && programParts.length > 0 ? { programParts } : {}),
            })
          : finish({ type: piece.kind === "assistant" ? "assistant_message" : "reasoning", turnId: row.run_id, itemId: piece.kind === "assistant" ? itemId : `${itemId}:r`, text });
      if (item) out.push(item);
    }
  }
  return out;
}
