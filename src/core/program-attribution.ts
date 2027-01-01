import type { PromptPart } from "../graph/engine/types.ts";

export interface ProgramPart {
  program: string;
  text: string;
}

export interface ProgramAttribution {
  program?: string;
  programText?: string;
  programParts?: ProgramPart[];
}

export function programAttribution(
  promptParts: readonly PromptPart[] | undefined,
  scrub: (text: string) => string,
): ProgramAttribution {
  const program = promptParts?.find((p) => p.program !== undefined)?.program;
  if (promptParts === undefined || program === undefined) return {};
  let programText: string | undefined;
  if (promptParts.some((p) => p.program !== program)) {
    programText = scrub(
      promptParts
        .filter((p) => p.program === program)
        .map((p) => p.text)
        .join("\n\n"),
    );
  }
  const names = new Set<string>();
  for (const p of promptParts) if (p.program !== undefined) names.add(p.program);
  let programParts: ProgramPart[] | undefined;
  if (names.size > 1) {
    programParts = [];
    for (const p of promptParts) {
      if (p.program !== undefined) programParts.push({ program: p.program, text: scrub(p.text) });
    }
  }
  return {
    program,
    ...(programText !== undefined ? { programText } : {}),
    ...(programParts !== undefined ? { programParts } : {}),
  };
}

export function readProgramParts(value: unknown): ProgramPart[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const out: ProgramPart[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) return undefined;
    const rec = item as { program?: unknown; text?: unknown };
    if (typeof rec.program !== "string" || rec.program.length === 0 || typeof rec.text !== "string") return undefined;
    out.push({ program: rec.program, text: rec.text });
  }
  return out;
}
