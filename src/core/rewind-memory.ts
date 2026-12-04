import { scrubSecrets } from "./event-log.ts";
import type { SqlDb as Database } from "./sqlite.ts";
import { inSpan, sessionBranches, type SessionBranch } from "./session-branches.ts";

export const REWIND_MEMORY_MAX_CHARS = 1200;

function clip(text: string, words: number): string {
  const w = text.trim().split(/\s+/).filter((x) => x !== "");
  return w.length <= words ? w.join(" ") : `${w.slice(0, words).join(" ")}…`;
}

function attemptsFrom(branches: readonly SessionBranch[], runId: string, cutSeq: number): SessionBranch[] {
  const picked: SessionBranch[] = [];
  const abandoned = branches.filter((b) => !b.active && b.forkPoint !== null);
  let grew = true;
  while (grew) {
    grew = false;
    for (const b of abandoned) {
      if (picked.includes(b)) continue;
      const fp = b.forkPoint!;
      const here = fp.runId === runId && fp.cutSeq >= cutSeq;
      const nested = picked.some((p) => p.spans.some((s) => s.runId === fp.runId && inSpan(fp.cutSeq, s)));
      if (here || nested) {
        picked.push(b);
        grew = true;
      }
    }
  }
  return picked.sort((a, b) => (a.abandonedAtSeq ?? 0) - (b.abandonedAtSeq ?? 0));
}

function neutral(text: string, words: number): string {
  return clip(text.replace(/[<>\s]+/g, " "), words);
}

function line(n: number, b: SessionBranch): string {
  const tried = b.prompt !== null ? `"${neutral(b.prompt, 20)}"` : "(no prompt recorded)";
  const v = b.verdict;
  const result = v === null ? "no verifier result" : `${v.ok ? "passed" : "failed"} (${v.label})${v.summary ? `: ${neutral(v.summary, 20)}` : ""}`;
  return `${n}. Tried ${tried}; ${result}.`;
}

export function rewindMemory(db: Database, sessionId: string, runId: string, cutSeq: number): { text: string; attempts: number } | null {
  const attempts = attemptsFrom(sessionBranches(db, sessionId), runId, cutSeq);
  if (attempts.length === 0) return null;
  const head = "The conversation was rewound to this point. Earlier attempts from here were abandoned; do not repeat them blindly:";
  let lines = attempts.map((b, i) => line(i + 1, b));
  let text = [head, ...lines].join("\n");
  while (text.length > REWIND_MEMORY_MAX_CHARS && lines.length > 1) {
    lines = lines.slice(1);
    text = [head, `(${attempts.length - lines.length} older attempt(s) omitted)`, ...lines].join("\n");
  }
  return { text: String(scrubSecrets(text) ?? "").slice(0, REWIND_MEMORY_MAX_CHARS), attempts: attempts.length };
}
