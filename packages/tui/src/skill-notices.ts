import type { NoteRow } from "./rows.ts";

export interface SkillNoticeEntry {
  name: string;
  status?: string;
  reason?: string;
  warnings?: string[];
}

function safeLabel(text: string): string {
  return text.replace(/<(?=\s*\/?\s*untrusted\s*-?\s*skills?\b)/gi, "&lt;");
}

function commandFor(entry: SkillNoticeEntry, status: string): string {
  if (status === "flagged") return `koichi skills accept ${entry.name}`;
  if (status === "needs-approval") return `koichi outside approve skill ${entry.name}`;
  return "koichi skills list";
}

export function skillNoticeRows(entries: readonly SkillNoticeEntry[]): NoteRow[] {
  const rows: NoteRow[] = [];
  entries.forEach((entry, index) => {
    if (typeof entry.name !== "string" || entry.name.length === 0) return;
    const name = safeLabel(entry.name);
    const status = typeof entry.status === "string" ? entry.status : "";
    const reason = typeof entry.reason === "string" ? safeLabel(entry.reason) : "";
    const warnings = Array.isArray(entry.warnings) ? entry.warnings.filter((w): w is string => typeof w === "string") : [];
    const changed = warnings.some((w) => /\bchanged\b/.test(w)) || /\bchanged\b/.test(reason);
    const command = commandFor({ ...entry, name }, status);
    let text: string | undefined;
    if (changed) {
      text = `Skill ${name} changed. Run: ${command}`;
    } else if (status === "held") {
      text = `Skill ${name} is held: ${reason.length > 0 ? reason : "waiting for a safety check"}. Run: ${command}`;
    } else if (status === "flagged") {
      text = `Skill ${name} was flagged by check. Run: ${command}`;
    } else if (status === "needs-approval") {
      text = `Skill ${name} has scripts and needs approval. Run: ${command}`;
    }
    if (text !== undefined) rows.push({ kind: "note", key: `skill-notice-${index}-${entry.name}`, text });
  });
  return rows;
}
