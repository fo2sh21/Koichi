import type { NoteRow } from "./rows.ts";

export interface SkillNoticeEntry {
  name: string;
  status?: string;
  reason?: string;
  warnings?: string[];
  hash?: string;
}

export interface SkillChangeMember {
  name: string;
  id: string;
}

export interface SkillChangeNotice {
  members: SkillChangeMember[];
  row: NoteRow;
}

export interface SkillNotices {
  top: NoteRow[];
  changed: SkillChangeNotice[];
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

type NoticeKind = "changed" | "held" | "flagged" | "needs-approval";

interface NoticeItem {
  index: number;
  rawName: string;
  name: string;
  status: string;
  reason: string;
  kind: NoticeKind;
  changeId: string;
}

function classify(entries: readonly SkillNoticeEntry[]): NoticeItem[] {
  const items: NoticeItem[] = [];
  entries.forEach((entry, index) => {
    if (typeof entry?.name !== "string" || entry.name.length === 0) return;
    const name = safeSkillNoticeText(entry.name);
    const status = typeof entry.status === "string" ? entry.status : "";
    const reason = typeof entry.reason === "string" ? safeSkillNoticeText(entry.reason) : "";
    const warnings = Array.isArray(entry.warnings) ? entry.warnings.filter((w): w is string => typeof w === "string") : [];
    const changed = warnings.some((w) => /\bchanged\b/.test(w)) || /\bchanged\b/.test(reason);
    const kind: NoticeKind | null = changed
      ? "changed"
      : status === "held"
        ? "held"
        : status === "flagged"
          ? "flagged"
          : status === "needs-approval"
            ? "needs-approval"
            : null;
    if (kind === null) return;
    const hash = typeof entry.hash === "string" && entry.hash.length > 0 ? entry.hash : undefined;
    const changeId = hash ?? [...warnings, reason].join("|");
    items.push({ index, rawName: entry.name, name, status, reason, kind, changeId });
  });
  return items;
}

function singleText(item: NoticeItem): string {
  const command = commandFor(item.name, item.status);
  if (item.kind === "changed") return `Skill ${item.name} changed. Run: ${command}`;
  if (item.kind === "held") return `Skill ${item.name} is held: ${item.reason.length > 0 ? item.reason : "waiting for a safety check"}. Run: ${command}`;
  if (item.kind === "flagged") return `Skill ${item.name} was flagged by check. Run: ${command}`;
  return `Skill ${item.name} has scripts and needs approval. Run: ${command}`;
}

export function skillNotices(entries: readonly SkillNoticeEntry[]): SkillNotices {
  const top: NoteRow[] = [];
  const changed: SkillChangeNotice[] = [];
  for (const item of classify(entries)) {
    const text = singleText(item);
    if (item.kind === "changed") {
      changed.push({
        members: [{ name: item.rawName, id: item.changeId }],
        row: { kind: "note", key: `skill-change-${item.index}-${item.rawName}`, text },
      });
    } else {
      top.push({ kind: "note", key: `skill-notice-${item.index}-${item.rawName}`, text });
    }
  }
  return { top, changed };
}

export function skillNoticeRows(entries: readonly SkillNoticeEntry[]): NoteRow[] {
  return skillNotices(entries).top;
}
