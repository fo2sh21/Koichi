import { randomBytes } from "node:crypto";
import { lstatSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { escapeTagMarkers, escapeUntrustedMarkers } from "../context/markers.ts";
import { scrubStringLarge, scrubStringWithFlag } from "../core/scrub.ts";
import { ensureStateSubdir } from "../core/state-dir.ts";
import { isStrippedFormatCodePoint, sanitizeText } from "../core/text-sanitize.ts";

export const HOOK_OUTPUT_MAX_BYTES = 1024 * 1024;
export const HOOK_OUTPUT_MAX_FILES = 200;
export const HOOK_REASON_MAX_CHARS = 500;

const OUTPUT_DIR = "hook-output";
const HOOK_OUTPUT_FILE_RE = /^[a-zA-Z0-9-]+-[a-zA-Z0-9-]+-(\d+)-[0-9a-f]{12}\.log$/;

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
    pruneHookOutputs(dir, file);
    return target;
  } catch {
    return null;
  }
}

function pruneHookOutputs(dir: string, keepFile: string): void {
  try {
    const entries: { name: string; mtimeMs: number; stamp: number }[] = [];
    for (const name of readdirSync(dir)) {
      const m = HOOK_OUTPUT_FILE_RE.exec(name);
      if (!m) continue;
      let mtimeMs = 0;
      try {
        const st = lstatSync(join(dir, name));
        if (!st.isFile() || st.isSymbolicLink()) continue;
        mtimeMs = st.mtimeMs;
      } catch {
        continue;
      }
      entries.push({ name, mtimeMs, stamp: Number(m[1]) });
    }
    if (entries.length <= HOOK_OUTPUT_MAX_FILES) return;
    entries.sort((a, b) => {
      if (a.name === keepFile) return -1;
      if (b.name === keepFile) return 1;
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      if (b.stamp !== a.stamp) return b.stamp - a.stamp;
      return b.name.localeCompare(a.name);
    });
    for (const entry of entries.slice(HOOK_OUTPUT_MAX_FILES)) {
      try {
        unlinkSync(join(dir, entry.name));
      } catch {}
    }
  } catch {}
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

export function cleanHookText(text: string): string {
  const flat = stripHidden(text);
  return scrubStringWithFlag(flat).out;
}

export function cleanReason(text: string): string {
  const scrubbed = cleanHookText(String(text));
  const escaped = escapeTagMarkers(escapeTagMarkers(escapeUntrustedMarkers(scrubbed), "untrusted-"), "hook");
  if (escaped.length <= HOOK_REASON_MAX_CHARS) return escaped;
  let cut = escaped.slice(0, HOOK_REASON_MAX_CHARS);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}
