import type { NoteRow } from "./rows.ts";

export interface SkillNoticeEntry {
  name: string;
  status?: string;
  reason?: string;
  warnings?: string[];
}

export function safeSkillNoticeText(text: string): string {
  const escaped = text.replace(/<(?=\s*\/?\s*untrusted\s*-?\s*skills?\b)/gi, "&lt;");
  let out = "";
  for (const ch of escaped) {
    const cp = ch.codePointAt(0)!;
    const hidden = /[\p{C}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u.test(ch);
    out += hidden ? `\\u{${cp.toString(16)}}` : ch;
  }
  return out;
}

function commandFor(name: string, status: string): string {
  if (status === "flagged") return `koichi skills accept ${name}`;
  if (status === "needs-approval") return `koichi outside approve skill ${name}`;
  return "koichi skills list";
}

export function skillNoticeRows(entries: readonly SkillNoticeEntry[]): NoteRow[] {
  const rows: NoteRow[] = [];
  entries.forEach((entry, index) => {
    if (typeof entry.name !== "string" || entry.name.length === 0) return;
    const name = safeSkillNoticeText(entry.name);
    const status = typeof entry.status === "string" ? entry.status : "";
    const reason = typeof entry.reason === "string" ? safeSkillNoticeText(entry.reason) : "";
    const warnings = Array.isArray(entry.warnings) ? entry.warnings.filter((w): w is string => typeof w === "string") : [];
    const changed = warnings.some((w) => /\bchanged\b/.test(w)) || /\bchanged\b/.test(reason);
    const command = commandFor(name, status);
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
