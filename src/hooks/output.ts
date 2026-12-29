import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { escapeUntrustedMarkers } from "../context/markers.ts";
import { scrubStringLarge, scrubStringWithFlag } from "../core/scrub.ts";
import { ensureStateSubdir } from "../core/state-dir.ts";
import { isStrippedFormatCodePoint, sanitizeText } from "../core/text-sanitize.ts";

export const HOOK_OUTPUT_MAX_BYTES = 1024 * 1024;
export const HOOK_REASON_MAX_CHARS = 500;

const OUTPUT_DIR = "hook-output";

function safePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 40) || "hook";
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = "";
  let bytes = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, "utf8");
    if (bytes + size > maxBytes) break;
    out += ch;
    bytes += size;
  }
  return out;
}

export function saveHookOutput(stateDir: string, job: string, name: string, output: string): string | null {
  try {
    const dir = ensureStateSubdir(stateDir, OUTPUT_DIR);
    const file = `${safePart(job)}-${safePart(name)}-${Date.now()}-${randomBytes(6).toString("hex")}.log`;
    const target = join(dir, file);
    const clean = truncateUtf8(scrubStringLarge(output), HOOK_OUTPUT_MAX_BYTES);
    writeFileSync(target, clean, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return target;
  } catch {
    return null;
  }
}

function stripHidden(text: string): string {
  const sanitized = sanitizeText(text);
  let out = "";
  for (const ch of sanitized) {
    const cp = ch.codePointAt(0)!;
    if (isStrippedFormatCodePoint(cp)) continue;
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) {
      out += " ";
      continue;
    }
    out += ch;
  }
  return out.replace(/\s+/g, " ").trim();
}

export function cleanReason(text: string): string {
  const scrubbed = scrubStringWithFlag(String(text)).out;
  const flat = stripHidden(scrubbed);
  const escaped = escapeUntrustedMarkers(flat).replace(/<(\/?\s*(?:untrusted-[\w-]+|hook)\b)/gi, "&lt;$1");
  if (escaped.length <= HOOK_REASON_MAX_CHARS) return escaped;
  let cut = escaped.slice(0, HOOK_REASON_MAX_CHARS);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}
