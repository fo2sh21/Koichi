import { homedir } from "node:os";
import { sep } from "node:path";

export function unscrubHomeDir(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith(`~${sep}`) || raw.startsWith("~/") || raw.startsWith("~\\")) return homedir() + raw.slice(1);
  return raw;
}
