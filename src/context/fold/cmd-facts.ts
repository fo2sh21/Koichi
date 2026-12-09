export interface CmdFacts {
  passed?: number;
  failed?: number;
  firstError?: string;
}

const PASS_RE = /(\d+)\s+(?:pass|passed|passing)\b/gi;
const FAIL_RE = /(\d+)\s+(?:fail|failed|failing)\b/gi;
const ERROR_RE = /\b(?:error|errors|fail|failed|failure|exception|panic|cannot|not found)\b|\w+Error\b/i;

function lastCount(text: string, re: RegExp): number | undefined {
  let out: number | undefined;
  for (const m of text.matchAll(re)) out = Number(m[1]);
  return out;
}

export function firstErrorLine(text: string): string | undefined {
  const line = text.split(/\r?\n/).find((l) => ERROR_RE.test(l));
  return line === undefined ? undefined : line.trim().slice(0, 200);
}

export function cmdFacts(output: string, failing: boolean): CmdFacts {
  const passed = lastCount(output, PASS_RE);
  const failed = lastCount(output, FAIL_RE);
  const firstError = failing ? firstErrorLine(output) : undefined;
  return {
    ...(passed !== undefined ? { passed } : {}),
    ...(failed !== undefined ? { failed } : {}),
    ...(firstError !== undefined ? { firstError } : {}),
  };
}
