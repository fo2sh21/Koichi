import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { containsSecretValue } from "../core/state-dir.ts";
import {
  isCriticalDeniedPath,
  isSecretPath,
  isSelfConfigPath,
  resolveInAllowedRoots,
  rootRealOf,
  SECRET_VALUE_PATTERNS,
  statRegular,
} from "../tools/contracts.ts";

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_TEXT_CHARS = 100_000;

export type AttachmentMedia = "image" | "text";

export interface AttachmentPart {
  name: string;
  media: AttachmentMedia;
  mime: string;
  bytes: number;
}

export interface LoadAttachmentOptions {
  projectRoot: string;
  allowedRoots?: readonly string[];
  stateDir?: string;
  harnessRoot?: string;
}

export type LoadAttachmentResult =
  | { ok: true; part: AttachmentPart; content: Buffer }
  | { ok: false; reason: string };

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GIF87A = Buffer.from("GIF87a", "ascii");
const GIF89A = Buffer.from("GIF89a", "ascii");
const RIFF = Buffer.from("RIFF", "ascii");
const WEBP = Buffer.from("WEBP", "ascii");
const PDF_MAGIC = Buffer.from("%PDF-", "ascii");
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const PNG_CHUNK_TYPES = /(?:IHDR|PLTE|IDAT|IEND|tEXt|zTXt|iTXt|bKGD|cHRM|gAMA|hIST|iCCP|pHYs|sBIT|sPLT|sRGB|tIME|tRNS|eXIf)/g;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function imageContainsSecret(content: Buffer, imageMime: string): boolean {
  const raw = content.toString("latin1");
  const printable = raw.replace(/[^\x20-\x7e]+/g, "\n");
  if (containsSecretValue(printable)) return true;
  const deanchored = SECRET_VALUE_PATTERNS.map(
    (re) => new RegExp(re.source.startsWith("\\b") ? re.source.slice(2) : re.source, re.flags),
  );
  const hitsDeanchored = (text: string): boolean => {
    for (const re of deanchored) {
      re.lastIndex = 0;
      if (re.test(text)) return true;
    }
    return false;
  };
  if (hitsDeanchored(printable)) return true;
  const headerLen = imageMime === "image/gif" ? 6 : imageMime === "image/webp" ? 12 : imageMime === "image/png" ? 8 : 0;
  if (headerLen > 0) {
    const bodyPrintable = raw.slice(headerLen).replace(/[^\x20-\x7e]+/g, "\n");
    if (containsSecretValue(bodyPrintable)) return true;
    if (hitsDeanchored(bodyPrintable)) return true;
    if (imageMime === "image/png" && containsSecretValue(bodyPrintable.replace(PNG_CHUNK_TYPES, "\n"))) return true;
    if (imageMime === "image/png" && hitsDeanchored(bodyPrintable.replace(PNG_CHUNK_TYPES, "\n"))) return true;
  }
  return false;
}

function detectImageMime(buf: Buffer): string | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC)) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 6 && (buf.subarray(0, 6).equals(GIF87A) || buf.subarray(0, 6).equals(GIF89A))) return "image/gif";
  if (buf.length >= 12 && buf.subarray(0, 4).equals(RIFF) && buf.subarray(8, 12).equals(WEBP)) return "image/webp";
  return null;
}

function textMimeForName(name: string): string {
  const ext = extname(name).toLowerCase();
  if (ext === ".md" || ext === ".markdown") return "text/markdown";
  if (ext === ".json") return "application/json";
  return "text/plain";
}

function readExactRegular(abs: string, expectedSize: number, expectedMtimeMs: number): Buffer | null {
  const fd = openSync(abs, "r");
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.nlink > 1 || fst.size !== expectedSize || fst.mtimeMs !== expectedMtimeMs) return null;
    const buf = Buffer.allocUnsafe(fst.size);
    let offset = 0;
    while (offset < fst.size) {
      const n = readSync(fd, buf, offset, fst.size - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    return offset === fst.size ? buf : buf.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

export function loadAttachment(path: string, opts: LoadAttachmentOptions): LoadAttachmentResult {
  const r = resolveInAllowedRoots(opts.projectRoot, opts.allowedRoots ?? [], path);
  if (r.status === "escape") return { ok: false, reason: `attachment path escapes allowed roots: ${path}` };
  if (r.status === "missing") return { ok: false, reason: `attachment not found: ${path}` };
  if (r.status === "unreadable") return { ok: false, reason: `attachment path unreachable: ${path} (${r.detail})` };

  const abs = r.abs;
  const name = basename(abs);
  if (isCriticalDeniedPath(abs)) return { ok: false, reason: `critical path denied: ${name}` };
  if (isSecretPath(abs, opts.stateDir)) return { ok: false, reason: `secret path refused: ${name}` };
  const harnessRootReal = opts.harnessRoot ? (rootRealOf(opts.harnessRoot) ?? resolve(opts.harnessRoot)) : undefined;
  if (isSelfConfigPath(abs, harnessRootReal)) return { ok: false, reason: `self-config path refused: ${name}` };

  const st = statRegular(abs);
  if (!st) return { ok: false, reason: `not a regular file: ${name}` };
  if (st.size > MAX_IMAGE_BYTES) {
    return { ok: false, reason: `attachment ${name} exceeds 5 MB limit (${st.size}B > ${MAX_IMAGE_BYTES}B)` };
  }

  let content: Buffer | null;
  try {
    content = readExactRegular(abs, st.size, st.mtimeMs);
  } catch (e) {
    return { ok: false, reason: `failed to read attachment ${name}: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!content) return { ok: false, reason: `attachment changed while reading: ${name}` };

  const imageMime = detectImageMime(content);
  if (imageMime) {
    if (!IMAGE_EXTENSIONS.has(extname(name).toLowerCase()) && content.byteLength > MAX_TEXT_CHARS) {
      return {
        ok: false,
        reason: `attachment ${name} exceeds ${MAX_TEXT_CHARS} byte text limit (${content.byteLength}B)`,
      };
    }
    if (imageContainsSecret(content, imageMime)) {
      return { ok: false, reason: `attachment ${name} contains a secret value and was refused` };
    }
    return { ok: true, part: { name, media: "image", mime: imageMime, bytes: content.byteLength }, content };
  }

  if (content.length >= 5 && content.subarray(0, 5).equals(PDF_MAGIC)) {
    return { ok: false, reason: `unsupported attachment type (PDF): ${name}` };
  }
  if (content.includes(0)) {
    return { ok: false, reason: `unsupported binary attachment (NUL byte): ${name}` };
  }

  let text: string;
  try {
    text = utf8Decoder.decode(content);
  } catch {
    return { ok: false, reason: `unsupported binary or non-UTF-8 attachment: ${name}` };
  }
  if (text.length > MAX_TEXT_CHARS) {
    return { ok: false, reason: `text attachment ${name} exceeds ${MAX_TEXT_CHARS} character limit (${text.length} chars)` };
  }
  if (containsSecretValue(text)) {
    return { ok: false, reason: `attachment ${name} contains a secret value and was refused` };
  }

  return {
    ok: true,
    part: { name, media: "text", mime: textMimeForName(name), bytes: content.byteLength },
    content,
  };
}
