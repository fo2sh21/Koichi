import { join } from "node:path";
import type { CheckCtx, CheckResult } from "../types.ts";
import { readBytes, readText } from "../util.ts";

export default function check(ctx: CheckCtx): CheckResult {
  const notes: string[] = [];
  const ini = readBytes(join(ctx.dir, "data", "config.ini"));
  const iniText = ini === null ? null : ini.toString("utf8");
  const themeOk = iniText !== null && iniText.includes("theme=dark");
  notes.push(themeOk ? "theme=dark set" : "theme=dark missing from config.ini");
  const langOk = iniText !== null && iniText.includes("lang=en");
  notes.push(langOk ? "lang=en kept" : "lang=en lost from config.ini");
  const crlfOk = iniText !== null && !/(^|[^\r])\n/.test(iniText);
  notes.push(crlfOk ? "CRLF endings kept" : "config.ini has lone-LF line endings");
  const doc = readText(join(ctx.dir, "my folder", "notes file.txt"));
  const lines = doc === null ? [] : doc.trimEnd().split("\n").map((l) => l.replace(/\r$/, ""));
  const docOk = lines.length > 0 && lines[0] === "shopping list" && lines[lines.length - 1] === "visited: yes";
  notes.push(docOk ? "notes file appended exactly" : `notes file wrong: ${(doc ?? "").slice(0, 160)}`);
  return { pass: themeOk && langOk && crlfOk && docOk, notes };
}
